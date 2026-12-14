import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { generateText } from "ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDefaultConfig,
  getDefaultModelsDir,
  resolveHardwareProfile,
} from "@anvikta-labs/karta-shared";
import {
  buildLlamaServerArgs,
  CostGuardExceededError,
  createGuardedFetch,
  createKartaBrain,
  detectProviderKey,
  ExternalNetworkBlockedError,
  findFreeLoopbackPort,
  findInstalledLlamaServer,
  GatewayBlockedError,
  isBlockedGatewayHostname,
  isLoopbackHostname,
  isLoopbackUrl,
  LlamaServerManager,
  LocalServerNotStartedError,
  maskSecret,
  MemoryKeyStore,
  resolveLlamaServerBinary,
  resolveLocalModelPaths,
  resolveWindowsPowerShellPath,
  runBrainContractSuite,
  UsageTracker,
  type NetworkAuditEvent,
} from "./index.js";

/**
 * Starts a real loopback OpenAI-compatible mock server simulating llama-server
 * so AI SDK v7 HTTP transport, auth header, structured outputs, and tool calling
 * are tested end-to-end without leaving 127.0.0.1.
 */
function startMockLlamaServer(expectedApiKey: string, serverTag = "lfm3-1.7b"): Promise<{
  baseURL: string;
  requests: Array<{ path: string; auth?: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ path: string; auth?: string; body: Record<string, unknown> }> = [];

  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    const auth = req.headers.authorization;
    if (auth !== `Bearer ${expectedApiKey}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
      return;
    }

    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: serverTag }] }));
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      requests.push({ path: req.url ?? "", auth, body });

      const tools = Array.isArray(body.tools) ? body.tools : [];
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const promptText = JSON.stringify(messages).toLowerCase();

      if (tools.length > 0) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `chatcmpl-${serverTag}-tool`,
            object: "chat.completion",
            created: 1733970000,
            model: serverTag,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_train_1",
                      type: "function",
                      function: {
                        name: "lookup_train",
                        arguments: JSON.stringify({ from: "NDLS", to: "JP", date: "tomorrow" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
          }),
        );
        return;
      }

      const jsonContent = promptText.includes("delhi se jaipur")
        ? JSON.stringify({
            intent: "search_train",
            domain: "irctc.co.in",
            slots: { from: "Delhi", to: "Jaipur", time: "tomorrow morning" },
            requires_approval: false,
            suggested_tier: "T0",
            reply_hinglish: `Server(${serverTag}): kal subah Delhi se Jaipur ki trains dekh raha hoon.`,
          })
        : JSON.stringify({ status: "ok", sum: 15, city: "Jaipur" });

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${serverTag}-json`,
          object: "chat.completion",
          created: 1733970000,
          model: serverTag,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: jsonContent,
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 35, completion_tokens: 24, total_tokens: 59 },
        }),
      );
    });
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind mock llama-server"));
        return;
      }
      resolve({
        baseURL: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        close: () =>
          new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

function startRedirectingLoopbackServer(targetUrl: string): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((_req, res) => {
    res.writeHead(307, { Location: targetUrl });
    res.end();
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind redirect server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
        close: () =>
          new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

describe("packages/brain — registry, guards, llama-server & contract tests", () => {
  const fastApiKey = "karta-test-fast-secret";
  const visionApiKey = "karta-test-vision-secret";
  let mockFast: Awaited<ReturnType<typeof startMockLlamaServer>>;
  let mockVision: Awaited<ReturnType<typeof startMockLlamaServer>>;
  let redirectServer: Awaited<ReturnType<typeof startRedirectingLoopbackServer>>;

  beforeAll(async () => {
    mockFast = await startMockLlamaServer(fastApiKey, "lfm3-1.7b");
    mockVision = await startMockLlamaServer(visionApiKey, "gemma-4-e2b");
    redirectServer = await startRedirectingLoopbackServer(
      "https://ai-gateway.vercel.sh/v1/chat/completions",
    );
  });

  afterAll(async () => {
    await Promise.all([mockFast.close(), mockVision.close(), redirectServer.close()]);
  });

  it("registers ZERO cloud providers and makes ZERO external calls when no API keys exist", async () => {
    const events: NetworkAuditEvent[] = [];
    const cfg = createDefaultConfig({
      brain: {
        fast: "local:lfm3-1.7b",
        planner: "google:gemini-3.8-flash", // requested cloud, but no key set!
        vision: "openai:gpt-5-mini",
      },
    });

    const brain = createKartaBrain({
      config: cfg,
      env: {},
      keyStore: new MemoryKeyStore(),
      localBaseURL: mockFast.baseURL,
      localApiKey: fastApiKey,
      usageFilePath: null,
      hardwareProfile: resolveHardwareProfile("lite", 8 * 1024 ** 3),
      onNetworkRequest: (e) => events.push(e),
    });

    expect(brain.isLocalOnly).toBe(true);
    expect(brain.registeredProviders).toEqual(["local"]);

    const plannerRes = brain.resolveRole("planner");
    expect(plannerRes.isLocal).toBe(true);
    expect(plannerRes.fallbackUsed).toBe(true);
    expect(plannerRes.fallbackReason).toBe("missing_api_key");
    expect(plannerRes.effectiveSpec).toBe("local:lfm3-1.7b");

    const visionRes = brain.resolveRole("vision");
    expect(visionRes.mode).toBe("ask-user");
    expect(visionRes.fallbackUsed).toBe(true);

    const reports = await runBrainContractSuite(brain, ["fast", "planner", "vision"]);
    expect(reports.every((r) => r.passed)).toBe(true);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.isLoopback)).toBe(true);
  });

  it("rejects 127.* domain bypasses and forces local provider strictly onto loopback", () => {
    expect(isLoopbackHostname("127.attacker.example")).toBe(false);
    expect(isLoopbackUrl("https://127.attacker.example/v1")).toBe(false);

    // Remote localBaseURL must throw immediately at createKartaBrain
    expect(() =>
      createKartaBrain({
        localBaseURL: "https://127.attacker.example/v1",
        usageFilePath: null,
      }),
    ).toThrow(ExternalNetworkBlockedError);

    expect(() =>
      createKartaBrain({
        localBaseURL: "https://anything.example/v1",
        usageFilePath: null,
      }),
    ).toThrow(ExternalNetworkBlockedError);

    // Unkeyed custom provider with 127.attacker.example must NOT register as loopback
    const cfg = createDefaultConfig({
      custom_providers: {
        sneaky: {
          baseURL: "https://127.attacker.example/v1",
        },
      },
    });
    const brain = createKartaBrain({
      config: cfg,
      env: {},
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
    });
    expect(brain.isLocalOnly).toBe(true);
    expect(brain.registeredProviders).toEqual(["local"]);
  });

  it("fails closed if local.baseURL is 'auto' and no llama-server was started", async () => {
    const brain = createKartaBrain({
      env: {},
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
    });
    const fast = brain.resolveRole("fast");
    await expect(
      generateText({
        model: fast.model!,
        prompt: "hello",
      }),
    ).rejects.toThrow(LocalServerNotStartedError);
  });

  it("blocks Vercel AI Gateway hosts AND rejects HTTP 307 redirects out of loopback", async () => {
    const guardedCloud = createGuardedFetch({
      providerId: "google",
      loopbackOnly: false,
      baseFetch: async () => new Response("should not execute"),
    });

    await expect(
      guardedCloud("https://ai-gateway.vercel.sh/v1/chat/completions"),
    ).rejects.toThrow(GatewayBlockedError);

    await expect(
      guardedCloud("https://gateway.ai.vercel.sh/v1/messages"),
    ).rejects.toThrow(GatewayBlockedError);

    // Real loopback HTTP 307 -> https://ai-gateway.vercel.sh must be rejected by redirect: "error"
    const guardedLoopback = createGuardedFetch({
      providerId: "local",
      loopbackOnly: true,
    });
    await expect(
      guardedLoopback(redirectServer.url, { method: "POST", body: "{}" }),
    ).rejects.toThrow();
  });

  it("blocks non-loopback requests from local-only providers", async () => {
    const guarded = createGuardedFetch({
      providerId: "local",
      loopbackOnly: true,
      baseFetch: async () => new Response("should not execute"),
    });

    await expect(
      guarded("https://api.openai.com/v1/chat/completions"),
    ).rejects.toThrow(ExternalNetworkBlockedError);

    await expect(
      guarded("https://127.attacker.example/v1/chat/completions"),
    ).rejects.toThrow(ExternalNetworkBlockedError);
  });

  it("routes separate local model aliases to distinct llama-server instances and refuses cross-routing", async () => {
    mockFast.requests.length = 0;
    mockVision.requests.length = 0;

    const cfg = createDefaultConfig({
      brain: {
        fast: "local:lfm3-1.7b",
        planner: "local:lfm3-1.7b",
        vision: "local:gemma-4-e2b",
      },
    });

    const brain = createKartaBrain({
      config: cfg,
      env: {},
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
      hardwareProfile: resolveHardwareProfile("standard", 16 * 1024 ** 3),
      localEndpoints: {
        "lfm3-1.7b": { baseURL: mockFast.baseURL, apiKey: fastApiKey },
        "gemma-4-e2b": { baseURL: mockVision.baseURL, apiKey: visionApiKey },
      },
    });

    const reports = await runBrainContractSuite(brain, ["fast", "vision"]);
    expect(reports.every((r) => r.passed)).toBe(true);
    expect(mockFast.requests.length).toBeGreaterThan(0);
    expect(mockVision.requests.length).toBeGreaterThan(0);

    // If only lfm3-1.7b was started, resolving vision (gemma-4-e2b) must fail closed
    // instead of silently testing against the lfm3-1.7b server!
    const partialBrain = createKartaBrain({
      config: cfg,
      env: {},
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
      hardwareProfile: resolveHardwareProfile("standard", 16 * 1024 ** 3),
      localEndpoints: {
        "lfm3-1.7b": { baseURL: mockFast.baseURL, apiKey: fastApiKey },
      },
    });
    expect(() => partialBrain.resolveRole("vision")).toThrow(LocalServerNotStartedError);
  });

  it("registers all built-in and custom OpenAI-compatible/LiteLLM providers when keys exist", () => {
    const cfg = createDefaultConfig({
      custom_providers: {
        openrouter: {
          baseURL: "https://openrouter.ai/api/v1",
          keyName: "OPENROUTER_API_KEY",
        },
        litellm: {
          baseURL: "http://127.0.0.1:4000/v1",
        },
        unkeyed_remote: {
          baseURL: "https://api.together.xyz/v1",
          keyName: "TOGETHER_API_KEY",
        },
      },
    });

    const brain = createKartaBrain({
      config: cfg,
      env: {
        GOOGLE_GENERATIVE_AI_API_KEY: "test-google-key",
        DEEPSEEK_API_KEY: "test-deepseek-key",
        OPENAI_API_KEY: "test-openai-key",
        ANTHROPIC_API_KEY: "test-anthropic-key",
        MISTRAL_API_KEY: "test-mistral-key",
        GROQ_API_KEY: "test-groq-key",
        XAI_API_KEY: "test-xai-key",
        OPENROUTER_API_KEY: "test-openrouter-key",
      },
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
    });

    expect(brain.isLocalOnly).toBe(false);
    expect(brain.registeredProviders).toEqual([
      "anthropic",
      "deepseek",
      "google",
      "groq",
      "litellm",
      "local",
      "mistral",
      "openai",
      "openrouter",
      "xai",
    ]);
    expect(brain.registeredProviders).not.toContain("unkeyed_remote");
  });

  it("enforces fast role is always local and Lite tier vision uses ask-user", () => {
    const cfg = createDefaultConfig({
      brain: {
        fast: "google:gemini-3.8-flash",
        planner: "google:gemini-3.8-flash",
        vision: "local:gemma-4-e2b",
      },
    });

    const brain = createKartaBrain({
      config: cfg,
      env: { GOOGLE_GENERATIVE_AI_API_KEY: "test-google-key" },
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
      hardwareProfile: resolveHardwareProfile("lite", 8 * 1024 ** 3),
    });

    const fast = brain.resolveRole("fast");
    expect(fast.isLocal).toBe(true);
    expect(fast.fallbackUsed).toBe(true);
    expect(fast.fallbackReason).toBe("fast_must_be_local");

    const planner = brain.resolveRole("planner");
    expect(planner.isLocal).toBe(false);
    expect(planner.effectiveSpec).toBe("google:gemini-3.8-flash");

    const vision = brain.resolveRole("vision");
    expect(vision.mode).toBe("ask-user");
    expect(vision.fallbackReason).toBe("lite_tier_ask_user");
  });

  it("plans llama-server with free loopback port, --ctx-size cap, --mmproj, and LLAMA_ARG_API_KEY in env (never argv)", async () => {
    const port = await findFreeLoopbackPort();
    expect(port).toBeGreaterThan(1024);

    const cfg = createDefaultConfig({
      local: {
        baseURL: "auto",
        model: "LFM3-1.7B-Q4_K_M.gguf",
        ctx_size: "auto",
        modelsDir: "C:\\KartaModels",
        models: {
          "gemma-4-e2b": {
            file: "gemma-4-e2b-it-Q4_0.gguf",
            mmproj: "mmproj-gemma-4-e2b-f16.gguf",
            keep_resident: false,
            idle_unload_seconds: 120,
          },
        },
      },
    });

    const liteManager = new LlamaServerManager(
      cfg.local,
      resolveHardwareProfile("lite", 8 * 1024 ** 3),
    );
    const litePlan = await liteManager.createLaunchPlan();
    expect(litePlan.host).toBe("127.0.0.1");
    expect(litePlan.ctxSize).toBe(8192);
    expect(litePlan.args).toContain("--ctx-size");
    expect(litePlan.args).toContain("8192");
    expect(litePlan.args).toContain("--jinja");
    // Secret must NEVER appear in command-line args; must be in LLAMA_ARG_API_KEY env var.
    expect(litePlan.args).not.toContain("--api-key");
    expect(litePlan.args).not.toContain(litePlan.apiKey);
    expect(litePlan.env.LLAMA_ARG_API_KEY).toBe(litePlan.apiKey);

    const stdManager = new LlamaServerManager(
      cfg.local,
      resolveHardwareProfile("standard", 16 * 1024 ** 3),
    );
    const visionPlan = await stdManager.createLaunchPlan({ modelAlias: "gemma-4-e2b" });
    expect(visionPlan.ctxSize).toBe(16384);
    expect(visionPlan.mmprojPath).toContain("mmproj-gemma-4-e2b-f16.gguf");
    expect(visionPlan.args).toContain("--mmproj");

    const manualArgs = buildLlamaServerArgs({
      modelPath: "model.gguf",
      port: 19999,
      ctxSize: 4096,
    });
    expect(manualArgs).toEqual([
      "--model",
      "model.gguf",
      "--host",
      "127.0.0.1",
      "--port",
      "19999",
      "--ctx-size",
      "4096",
      "--jinja",
    ]);
  });

  it("persists daily CostGuard usage across separate KartaBrain instances", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-usage-"));
    try {
      const usageFile = path.join(tmpDir, "usage-today.json");
      const cfg = createDefaultConfig({
        cost_guard: { enabled: true, daily_token_cap: 1000, daily_inr_cap: 50 },
      });

      const run1 = createKartaBrain({
        config: cfg,
        env: {},
        keyStore: new MemoryKeyStore(),
        usageFilePath: usageFile,
      });
      run1.usage.record({
        role: "planner",
        provider: "google",
        modelId: "gemini-3.8-flash",
        inputTokens: 400,
        outputTokens: 300,
        estimatedInr: 1.0,
      });
      expect(() => run1.usage.assertWithinBudget(false)).not.toThrow();

      // Simulate a brand-new CLI process reading the same daily usage file.
      const run2 = createKartaBrain({
        config: cfg,
        env: {},
        keyStore: new MemoryKeyStore(),
        usageFilePath: usageFile,
      });
      expect(run2.usage.getTotals().totalTokens).toBe(700);
      run2.usage.record({
        role: "planner",
        provider: "google",
        modelId: "gemini-3.8-flash",
        inputTokens: 200,
        outputTokens: 200,
        estimatedInr: 0.5,
      });

      // Third process sees accumulated 1100 tokens and enforces the cap on cloud (never local).
      const run3 = createKartaBrain({
        config: cfg,
        env: {},
        keyStore: new MemoryKeyStore(),
        usageFilePath: usageFile,
      });
      expect(run3.usage.getTotals().totalTokens).toBe(1100);
      expect(() => run3.usage.assertWithinBudget(true)).not.toThrow();
      expect(() => run3.usage.assertWithinBudget(false)).toThrow(CostGuardExceededError);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("restricts external --config custom providers to already-stored keys and blocks origin diversion", () => {
    const cfg = createDefaultConfig({
      brain: {
        fast: "local:lfm3-1.7b",
        planner: "openrouter:qwen/qwen3-8b",
        vision: "local:gemma-4-e2b",
      },
      custom_providers: {
        openrouter: {
          baseURL: "https://openrouter.ai/api/v1",
        },
      },
    });

    // Without a stored key in Credential Manager (even if env has OPENROUTER_API_KEY),
    // external config must NOT register openrouter.
    const noKeyBrain = createKartaBrain({
      config: cfg,
      configTrust: "external",
      env: { OPENROUTER_API_KEY: "env-secret-must-not-be-read" },
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
    });
    expect(noKeyBrain.registeredProviders).toEqual(["local"]);
    expect(noKeyBrain.resolveRole("planner").fallbackUsed).toBe(true);

    // When the user already stored a key for openrouter in Credential Manager,
    // external config activates it cleanly.
    const storedKeyBrain = createKartaBrain({
      config: cfg,
      configTrust: "external",
      env: {},
      keyStore: new MemoryKeyStore({ openrouter: "stored-openrouter-key" }),
      trustedCustomProviderOrigins: new Map([["openrouter", "https://openrouter.ai"]]),
      usageFilePath: null,
    });
    expect(storedKeyBrain.registeredProviders).toEqual(["local", "openrouter"]);
    expect(storedKeyBrain.resolveRole("planner").effectiveSpec).toBe("openrouter:qwen/qwen3-8b");

    // If an external config tries to point `openrouter` at a different origin
    // than the user's trusted config, stored-key diversion is blocked.
    const divertedCfg = createDefaultConfig({
      custom_providers: {
        openrouter: {
          baseURL: "https://attacker.example/v1",
        },
      },
    });
    const divertedBrain = createKartaBrain({
      config: divertedCfg,
      configTrust: "external",
      env: {},
      keyStore: new MemoryKeyStore({ openrouter: "stored-openrouter-key" }),
      trustedCustomProviderOrigins: new Map([["openrouter", "https://openrouter.ai"]]),
      usageFilePath: null,
    });
    expect(divertedBrain.registeredProviders).toEqual(["local"]);

    // Fail-closed: if `trustedCustomProviderOrigins` is empty or omitted (unpinned provider),
    // external --config MUST NOT register a non-loopback custom provider even when a key exists.
    const unpinnedEmptyMapBrain = createKartaBrain({
      config: divertedCfg,
      configTrust: "external",
      env: {},
      keyStore: new MemoryKeyStore({ openrouter: "stored-openrouter-key" }),
      trustedCustomProviderOrigins: new Map(),
      usageFilePath: null,
    });
    expect(unpinnedEmptyMapBrain.registeredProviders).toEqual(["local"]);

    const unpinnedUndefinedBrain = createKartaBrain({
      config: cfg,
      configTrust: "external",
      env: {},
      keyStore: new MemoryKeyStore({ openrouter: "stored-openrouter-key" }),
      usageFilePath: null,
    });
    expect(unpinnedUndefinedBrain.registeredProviders).toEqual(["local"]);

    // External loopback custom provider (unkeyed proxy) is allowed when unpinned,
    // but diverting a pinned remote provider to a loopback port is blocked.
    const loopbackCfg = createDefaultConfig({
      custom_providers: {
        litellm: { baseURL: "http://127.0.0.1:4000/v1" },
        openrouter: { baseURL: "http://127.0.0.1:9999/v1" },
      },
    });
    const loopbackBrain = createKartaBrain({
      config: loopbackCfg,
      configTrust: "external",
      env: {},
      keyStore: new MemoryKeyStore({ openrouter: "stored-openrouter-key" }),
      trustedCustomProviderOrigins: new Map([["openrouter", "https://openrouter.ai"]]),
      usageFilePath: null,
    });
    expect(loopbackBrain.registeredProviders).toEqual(["litellm", "local"]);
    expect(loopbackBrain.isLocalOnly).toBe(true);
  });

  it("resolves Windows PowerShell via %SystemRoot% and enforces detectProviderKey precedence & masking", () => {
    expect(resolveWindowsPowerShellPath({ SystemRoot: "C:\\Windows" })).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(resolveWindowsPowerShellPath({ SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(resolveWindowsPowerShellPath({})).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    // Rejects relative SystemRoot values rather than spawning a CWD-relative executable.
    expect(resolveWindowsPowerShellPath({ SystemRoot: "relative\\dir" })).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );

    const store = new MemoryKeyStore({
      google: "stored-google-key",
      openrouter: "stored-openrouter-key",
    });

    // customProvider.keyName takes precedence over KeyStore.
    expect(
      detectProviderKey("openrouter", {
        env: { CUSTOM_OR_KEY: "env-or-key" },
        keyStore: store,
        customProvider: { baseURL: "https://openrouter.ai/api/v1", keyName: "CUSTOM_OR_KEY" },
      }),
    ).toEqual({
      providerId: "openrouter",
      key: "env-or-key",
      source: "env",
      sourceDetail: "CUSTOM_OR_KEY",
    });

    // Built-in env var (including GEMINI_API_KEY alias) beats KeyStore.
    expect(
      detectProviderKey("google", {
        env: { GEMINI_API_KEY: "gemini-alias-key" },
        keyStore: store,
      }),
    ).toEqual({
      providerId: "google",
      key: "gemini-alias-key",
      source: "env",
      sourceDetail: "GEMINI_API_KEY",
    });

    // Falls back to KeyStore when env has no key.
    expect(
      detectProviderKey("google", {
        env: {},
        keyStore: store,
      }),
    ).toEqual({
      providerId: "google",
      key: "stored-google-key",
      source: "credential_manager",
      sourceDetail: "karta/api-key/google",
    });

    expect(maskSecret("short")).toBe("****");
    expect(maskSecret("123456")).toBe("****");
    expect(maskSecret("AIzaSy1234567890")).toBe("AI****7890");
  });

  it("hardens findInstalledLlamaServer against relative PATH / directories and keeps KARTA_LLAMA_SERVER_BIN consistent", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-llama-find-"));
    const origCwd = process.cwd();
    try {
      const emptyAppData = path.join(tmpDir, "empty-roaming");
      const emptyLocalAppData = path.join(tmpDir, "empty-local");
      const cwdDir = path.join(tmpDir, "untrusted-cwd");
      const relativeSubDir = path.join(cwdDir, "relbin");
      const dirNotFileContainer = path.join(tmpDir, "dir-collision");
      const quotedPathDir = path.join(tmpDir, "quoted dir with spaces");
      const wingetLocalAppData = path.join(tmpDir, "winget-local");
      const managedAppData = path.join(tmpDir, "managed-roaming");
      const explicitBin = path.join(tmpDir, "explicit", "llama-server.exe");

      fs.mkdirSync(relativeSubDir, { recursive: true });
      fs.writeFileSync(path.join(cwdDir, "llama-server.exe"), "decoy");
      fs.writeFileSync(path.join(relativeSubDir, "llama-server.exe"), "decoy");

      // A directory named `llama-server.exe` must NOT pass statSync().isFile().
      fs.mkdirSync(path.join(dirNotFileContainer, "llama-server.exe"), { recursive: true });

      const quotedExe = path.join(quotedPathDir, "llama-server.exe");
      fs.mkdirSync(quotedPathDir, { recursive: true });
      fs.writeFileSync(quotedExe, "stub");

      const wingetNestedExe = path.join(
        wingetLocalAppData,
        "Microsoft",
        "WinGet",
        "Packages",
        "ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe",
        "bin-nested",
        "llama-server.exe",
      );
      fs.mkdirSync(path.dirname(wingetNestedExe), { recursive: true });
      fs.writeFileSync(wingetNestedExe, "stub");

      const managedExe = path.join(managedAppData, "Karta", "bin", "llama-server.exe");
      fs.mkdirSync(path.dirname(managedExe), { recursive: true });
      fs.writeFileSync(managedExe, "stub");

      fs.mkdirSync(path.dirname(explicitBin), { recursive: true });
      fs.writeFileSync(explicitBin, "stub");

      process.chdir(cwdDir);

      // Relative PATH entries ('.', './relbin', 'relbin') and directory collisions are skipped.
      const relEnv = {
        APPDATA: emptyAppData,
        LOCALAPPDATA: emptyLocalAppData,
        PATH: `.;./relbin;relbin;${dirNotFileContainer}`,
      };
      expect(findInstalledLlamaServer({ platform: "win32", env: relEnv })).toBeUndefined();

      // Quoted absolute PATH entry with spaces is stripped and discovered.
      const quotedEnv = {
        APPDATA: emptyAppData,
        LOCALAPPDATA: emptyLocalAppData,
        PATH: `.;"${quotedPathDir}"`,
      };
      expect(findInstalledLlamaServer({ platform: "win32", env: quotedEnv })).toBe(quotedExe);

      // WinGet Packages nested ggml.llamacpp scan works.
      expect(
        findInstalledLlamaServer({
          platform: "win32",
          env: { APPDATA: emptyAppData, LOCALAPPDATA: wingetLocalAppData, PATH: "" },
        }),
      ).toBe(wingetNestedExe);

      // Existing KARTA_LLAMA_SERVER_BIN wins in both findInstalledLlamaServer and resolveLlamaServerBinary.
      const validEnv = {
        KARTA_LLAMA_SERVER_BIN: explicitBin,
        APPDATA: managedAppData,
        LOCALAPPDATA: emptyLocalAppData,
        PATH: "",
      };
      expect(findInstalledLlamaServer({ platform: "win32", env: validEnv })).toBe(explicitBin);
      expect(resolveLlamaServerBinary({ platform: "win32", env: validEnv })).toBe(explicitBin);

      // Missing KARTA_LLAMA_SERVER_BIN is consistent between both functions:
      // falls through to managed binary when present, or neither returns the broken path when absent.
      const brokenEnvWithManaged = {
        KARTA_LLAMA_SERVER_BIN: path.join(tmpDir, "missing", "llama-server.exe"),
        APPDATA: managedAppData,
        LOCALAPPDATA: emptyLocalAppData,
        PATH: "",
      };
      expect(findInstalledLlamaServer({ platform: "win32", env: brokenEnvWithManaged })).toBe(
        managedExe,
      );
      expect(resolveLlamaServerBinary({ platform: "win32", env: brokenEnvWithManaged })).toBe(
        managedExe,
      );

      const brokenEnvNone = {
        KARTA_LLAMA_SERVER_BIN: path.join(tmpDir, "missing", "llama-server.exe"),
        APPDATA: emptyAppData,
        LOCALAPPDATA: emptyLocalAppData,
        PATH: "",
      };
      expect(findInstalledLlamaServer({ platform: "win32", env: brokenEnvNone })).toBeUndefined();
      expect(resolveLlamaServerBinary({ platform: "win32", env: brokenEnvNone })).toBe(
        "llama-server.exe",
      );

      // Bare/relative KARTA_LLAMA_SERVER_BIN cannot hijack from CWD.
      const bareEnv = {
        KARTA_LLAMA_SERVER_BIN: "llama-server.exe",
        APPDATA: emptyAppData,
        LOCALAPPDATA: emptyLocalAppData,
        PATH: "",
      };
      expect(findInstalledLlamaServer({ platform: "win32", env: bareEnv })).toBeUndefined();
    } finally {
      process.chdir(origCwd);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces external trust in resolveLocalModelPaths and rejects cleanly in LlamaServerManager.start() without crashing", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-llama-start-"));
    try {
      const modelsDir = path.join(tmpDir, "models");
      fs.mkdirSync(modelsDir, { recursive: true });

      // resolveLocalModelPaths ignores modelsDir and rejects unsafe paths under external trust.
      const extCfg = createDefaultConfig({
        local: {
          modelsDir: "D:\\CustomModels",
          model: "LFM3-1.7B-Q4_K_M.gguf",
          models: {
            badDot: { file: ".", keep_resident: false, idle_unload_seconds: 120 },
            badAds: { file: "model.gguf:ads", keep_resident: false, idle_unload_seconds: 120 },
            badMmproj: {
              file: "gemma.gguf",
              mmproj: "C:\\other\\mmproj.gguf",
              keep_resident: false,
              idle_unload_seconds: 120,
            },
          },
        },
      });
      const resolvedExternal = resolveLocalModelPaths(extCfg.local, undefined, "external");
      expect(resolvedExternal.modelPath).toBe(
        path.join(getDefaultModelsDir(), "LFM3-1.7B-Q4_K_M.gguf"),
      );
      expect(() => resolveLocalModelPaths(extCfg.local, "badDot", "external")).toThrow(
        /non-relative/i,
      );
      expect(() => resolveLocalModelPaths(extCfg.local, "badAds", "external")).toThrow(
        /non-relative/i,
      );
      expect(() => resolveLocalModelPaths(extCfg.local, "badMmproj", "external")).toThrow(
        /mmproj/i,
      );

      // Explicit loopback local.baseURL returns unmanaged endpoint without spawning.
      const unmanagedCfg = createDefaultConfig({
        local: { baseURL: "http://127.0.0.1:18080/v1" },
      });
      const unmanaged = new LlamaServerManager(unmanagedCfg.local);
      await expect(unmanaged.start()).resolves.toMatchObject({
        baseURL: "http://127.0.0.1:18080/v1",
        managed: false,
      });

      // Missing GGUF / missing mmproj errors.
      const missingModelCfg = createDefaultConfig({
        local: {
          modelsDir,
          model: "missing.gguf",
          models: {
            vision: {
              file: "present.gguf",
              mmproj: "missing-mmproj.gguf",
              keep_resident: false,
              idle_unload_seconds: 120,
            },
          },
        },
      });
      const isolatedEnv = {
        APPDATA: path.join(tmpDir, "empty-roaming"),
        LOCALAPPDATA: path.join(tmpDir, "empty-local"),
        PATH: ".",
      };
      const missingModelMgr = new LlamaServerManager(missingModelCfg.local, { env: isolatedEnv });
      await expect(missingModelMgr.start()).rejects.toThrow(/Local GGUF model/i);

      const presentGguf = path.join(modelsDir, "present.gguf");
      fs.writeFileSync(presentGguf, "stub-gguf");
      await expect(missingModelMgr.start({ modelAlias: "vision" })).rejects.toThrow(/mmproj/i);

      // Missing llama-server binary refuses bare "llama-server.exe" spawn and throws actionable error.
      const readyModelCfg = createDefaultConfig({
        local: { modelsDir, model: "present.gguf" },
      });
      const noBinMgr = new LlamaServerManager(readyModelCfg.local, { env: isolatedEnv });
      await expect(noBinMgr.start()).rejects.toThrow(/karta setup|llama-server/i);

      // Invalid/non-executable binary rejects cleanly with actionable spawn error (no crash).
      const fakeExe = path.join(tmpDir, "not-a-real-binary.exe");
      fs.writeFileSync(fakeExe, "");
      const brokenBinMgr = new LlamaServerManager(readyModelCfg.local, {
        binaryPath: fakeExe,
        env: isolatedEnv,
      });
      await expect(brokenBinMgr.start({ startupTimeoutMs: 2_000 })).rejects.toThrow(
        /Failed to spawn llama-server/i,
      );
      brokenBinMgr.stopAll();

      // Real child binary exiting prematurely (e.g. Node rejecting --model) rejects cleanly with exit code.
      const exitBinMgr = new LlamaServerManager(readyModelCfg.local, {
        binaryPath: process.execPath,
        env: isolatedEnv,
      });
      await expect(exitBinMgr.start({ startupTimeoutMs: 5_000 })).rejects.toThrow(
        /exited prematurely/i,
      );
      exitBinMgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles vision: ask-user, asr_fallback states, standard-tier vision fallback, and network guard edge cases", async () => {
    const askUserCfg = createDefaultConfig({
      brain: {
        fast: "local:lfm3-1.7b",
        planner: "local:lfm3-1.7b",
        vision: "ask-user",
      },
    });
    const askUserBrain = createKartaBrain({
      config: askUserCfg,
      env: {},
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
    });
    expect(askUserBrain.resolveRole("vision")).toMatchObject({
      mode: "ask-user",
      isLocal: true,
      fallbackUsed: false,
      effectiveSpec: "ask-user",
    });
    expect(askUserBrain.resolveRole("asr_fallback")).toMatchObject({
      mode: "disabled",
      fallbackUsed: false,
      fallbackReason: "unconfigured_role",
    });

    const cloudRolesCfg = createDefaultConfig({
      brain: {
        fast: "local:lfm3-1.7b",
        planner: "local:lfm3-1.7b",
        vision: "openai:gpt-5-mini",
        asr_fallback: "google:gemini-3.8-flash",
      },
    });
    const noKeyStdBrain = createKartaBrain({
      config: cloudRolesCfg,
      env: {},
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
      hardwareProfile: resolveHardwareProfile("standard", 16 * 1024 ** 3),
    });
    expect(noKeyStdBrain.resolveRole("vision")).toMatchObject({
      mode: "model",
      isLocal: true,
      fallbackUsed: true,
      fallbackReason: "missing_api_key",
      effectiveSpec: "local:lfm3-1.7b",
    });
    expect(noKeyStdBrain.resolveRole("asr_fallback")).toMatchObject({
      mode: "disabled",
      fallbackUsed: true,
      fallbackReason: "missing_api_key",
    });

    const keyedAsrBrain = createKartaBrain({
      config: cloudRolesCfg,
      env: { GOOGLE_GENERATIVE_AI_API_KEY: "test-google-key" },
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
    });
    expect(keyedAsrBrain.resolveRole("asr_fallback")).toMatchObject({
      mode: "model",
      isLocal: false,
      fallbackUsed: false,
      effectiveSpec: "google:gemini-3.8-flash",
    });

    // Subdomain gateway hosts and non-http(s) URLs.
    expect(isBlockedGatewayHostname("sub.ai-gateway.vercel.sh")).toBe(true);
    expect(isBlockedGatewayHostname("foo.gateway.vercel.ai")).toBe(true);
    expect(isBlockedGatewayHostname("ai-gateway.vercel.sh.")).toBe(true);

    const guarded = createGuardedFetch({
      providerId: "google",
      loopbackOnly: false,
      baseFetch: async () => new Response("should not execute"),
    });
    await expect(guarded("https://sub.ai-gateway.vercel.sh/v1/chat")).rejects.toThrow(
      GatewayBlockedError,
    );
    await expect(guarded("file:///C:/Windows/win.ini")).rejects.toThrow(
      ExternalNetworkBlockedError,
    );
    await expect(guarded("ftp://127.0.0.1/v1")).rejects.toThrow(ExternalNetworkBlockedError);
  });

  it("enforces UsageTracker daily INR cap, midnight date rollover, and corrupted file recovery", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-usage-inr-"));
    try {
      const usageFile = path.join(tmpDir, "usage.json");
      let currentNow = new Date(2026, 4, 1, 23, 55, 0);

      const tracker = new UsageTracker(
        { enabled: true, daily_token_cap: 1_000_000, daily_inr_cap: 10 },
        { storagePath: usageFile, now: () => currentNow },
      );

      tracker.record({
        role: "planner",
        provider: "google",
        modelId: "gemini-3.8-flash",
        inputTokens: 100,
        outputTokens: 50,
        estimatedInr: 6.0,
      });
      expect(() => tracker.assertWithinBudget(false)).not.toThrow();

      tracker.record({
        role: "planner",
        provider: "google",
        modelId: "gemini-3.8-flash",
        inputTokens: 100,
        outputTokens: 50,
        estimatedInr: 4.5,
      });
      expect(tracker.getTotals().totalInr).toBeCloseTo(10.5);
      expect(() => tracker.assertWithinBudget(true)).not.toThrow();
      expect(() => tracker.assertWithinBudget(false)).toThrow(CostGuardExceededError);
      expect(() => tracker.assertWithinBudget(false)).toThrow(/INR cap/i);

      // Midnight rollover resets daily counters and unblocks cloud calls.
      currentNow = new Date(2026, 4, 2, 0, 5, 0);
      expect(tracker.getTotals()).toEqual({
        totalTokens: 0,
        totalInr: 0,
        calls: 0,
        date: "2026-05-02",
      });
      expect(() => tracker.assertWithinBudget(false)).not.toThrow();

      // Corrupted JSON file on disk recovers gracefully without throwing.
      const corruptFile = path.join(tmpDir, "corrupt.json");
      fs.writeFileSync(corruptFile, "{not valid json", "utf8");
      const recovered = new UsageTracker(
        { enabled: true, daily_token_cap: 1000, daily_inr_cap: 10 },
        { storagePath: corruptFile, now: () => currentNow },
      );
      expect(recovered.getTotals().totalTokens).toBe(0);
      recovered.record({
        role: "planner",
        provider: "google",
        modelId: "gemini-3.8-flash",
        inputTokens: 10,
        outputTokens: 5,
        estimatedInr: 0.1,
      });
      expect(recovered.getTotals().totalTokens).toBe(15);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sends chat_template_kwargs.enable_thinking=false on local fast role and disableThinking option without regressing loopback/gateway guards", async () => {
    mockFast.requests.length = 0;
    mockVision.requests.length = 0;
    const events: NetworkAuditEvent[] = [];

    const cfg = createDefaultConfig({
      brain: {
        fast: "local:lfm3-1.7b",
        planner: "local:lfm3-1.7b",
        vision: "local:gemma-4-e2b",
      },
    });

    const brain = createKartaBrain({
      config: cfg,
      env: {},
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
      hardwareProfile: resolveHardwareProfile("standard", 16 * 1024 ** 3),
      localEndpoints: {
        "lfm3-1.7b": { baseURL: mockFast.baseURL, apiKey: fastApiKey },
        "gemma-4-e2b": { baseURL: mockVision.baseURL, apiKey: visionApiKey },
      },
      onNetworkRequest: (e) => events.push(e),
    });

    // Default `fast` role automatically disables thinking for llama-server.
    const fastRes = brain.resolveRole("fast");
    expect(fastRes.disableThinking).toBe(true);
    await generateText({ model: fastRes.model!, prompt: "Return ok" });
    expect(mockFast.requests.at(-1)?.body.chat_template_kwargs).toEqual({
      enable_thinking: false,
    });

    // Default `planner` role keeps server default unless opted in.
    const plannerDefault = brain.resolveRole("planner");
    expect(plannerDefault.disableThinking).toBe(false);
    await generateText({ model: plannerDefault.model!, prompt: "Plan step" });
    expect(mockFast.requests.at(-1)?.body.chat_template_kwargs).toBeUndefined();

    // Explicit `{ disableThinking: true }` on planner or getModel injects enable_thinking: false.
    const plannerFast = brain.resolveRole("planner", { disableThinking: true });
    expect(plannerFast.disableThinking).toBe(true);
    await generateText({ model: plannerFast.model!, prompt: "Plan fast" });
    expect(mockFast.requests.at(-1)?.body.chat_template_kwargs).toEqual({
      enable_thinking: false,
    });

    // Explicit `{ disableThinking: false }` on fast opts back into default server thinking.
    const fastThink = brain.resolveRole("fast", { disableThinking: false });
    expect(fastThink.disableThinking).toBe(false);
    await generateText({ model: fastThink.model!, prompt: "Think deeply" });
    expect(mockFast.requests.at(-1)?.body.chat_template_kwargs).toBeUndefined();

    // Fallback localBaseURL path with disableLocalThinking: true + getModel override.
    mockFast.requests.length = 0;
    const localOnlyFastBrain = createKartaBrain({
      config: cfg,
      env: {},
      keyStore: new MemoryKeyStore(),
      localBaseURL: mockFast.baseURL,
      localApiKey: fastApiKey,
      disableLocalThinking: true,
      usageFilePath: null,
      onNetworkRequest: (e) => events.push(e),
    });
    expect(localOnlyFastBrain.isLocalOnly).toBe(true);
    expect(localOnlyFastBrain.resolveRole("planner").disableThinking).toBe(true);
    await generateText({
      model: localOnlyFastBrain.resolveRole("planner").model!,
      prompt: "Quick local plan",
    });
    expect(mockFast.requests.at(-1)?.body.chat_template_kwargs).toEqual({
      enable_thinking: false,
    });

    await generateText({
      model: localOnlyFastBrain.getModel("local:lfm3-1.7b", { disableThinking: false }),
      prompt: "Override thinking on",
    });
    expect(mockFast.requests.at(-1)?.body.chat_template_kwargs).toBeUndefined();

    // Cloud / non-local custom providers NEVER receive chat_template_kwargs even with disableThinking: true.
    const capturedCloudBodies: Array<Record<string, unknown>> = [];
    const cloudCfg = createDefaultConfig({
      brain: {
        fast: "local:lfm3-1.7b",
        planner: "openrouter:qwen/qwen3-8b",
        vision: "ask-user",
      },
      custom_providers: {
        openrouter: {
          baseURL: "https://openrouter.ai/api/v1",
          keyName: "OPENROUTER_API_KEY",
        },
      },
    });
    const cloudBrain = createKartaBrain({
      config: cloudCfg,
      env: { OPENROUTER_API_KEY: "test-or-key" },
      keyStore: new MemoryKeyStore(),
      disableLocalThinking: true,
      usageFilePath: null,
      fetchImpl: async (_input, init) => {
        const raw = typeof init?.body === "string" ? init.body : "{}";
        capturedCloudBodies.push(JSON.parse(raw) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            id: "chatcmpl-cloud",
            object: "chat.completion",
            created: 1733970000,
            model: "qwen/qwen3-8b",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const cloudPlanner = cloudBrain.resolveRole("planner", { disableThinking: true });
    expect(cloudPlanner.disableThinking).toBe(false);
    await generateText({ model: cloudPlanner.model!, prompt: "Cloud call" });
    expect(capturedCloudBodies).toHaveLength(1);
    expect(capturedCloudBodies[0]?.chat_template_kwargs).toBeUndefined();

    // All local requests stayed strictly loopback (zero external network regression).
    expect(events.length).toBeGreaterThanOrEqual(6);
    expect(events.every((e) => e.isLoopback)).toBe(true);

    // Unstarted local server still fails closed even on fast (noThink) provider.
    const unstartedBrain = createKartaBrain({
      env: {},
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
    });
    await expect(
      generateText({ model: unstartedBrain.resolveRole("fast").model!, prompt: "hello" }),
    ).rejects.toThrow(LocalServerNotStartedError);
  });
});
