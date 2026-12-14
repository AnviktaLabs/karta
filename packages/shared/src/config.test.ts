import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDefaultConfig,
  DEFAULT_CONFIG_YAML_TEMPLATE,
  DEFAULT_COST_GUARD,
  ExternalBrainConfigSchema,
  isSafeRelativeModelFilename,
  isStrictLoopbackHostname,
  isStrictLoopbackUrl,
  isTrustedConfigPath,
  KartaConfigSchema,
  loadConfig,
  parseConfigYaml,
  parseExternalConfigYaml,
  parseModelSpec,
  resolveEffectiveCtxSize,
  resolveHardwareProfile,
  saveConfig,
  writeDefaultConfigTemplate,
} from "./index.js";

describe("shared config schemas & loader", () => {
  it("defaults to strictly local-only brain configuration", () => {
    const cfg = createDefaultConfig();
    expect(cfg.brain.fast).toBe("local:lfm3-1.7b");
    expect(cfg.brain.planner).toBe("local:lfm3-1.7b");
    expect(cfg.brain.vision).toBe("local:gemma-4-e2b");
    expect(cfg.brain.asr_fallback).toBeUndefined();
    expect(cfg.local.baseURL).toBe("auto");
    expect(cfg.local.ctx_size).toBe("auto");
    expect(Object.keys(cfg.custom_providers)).toHaveLength(0);
  });

  it("parses shipped config.default.yaml as local-only", () => {
    const defaultYamlPath = path.resolve(process.cwd(), "config.default.yaml");
    const raw = fs.readFileSync(defaultYamlPath, "utf8");
    const cfg = parseConfigYaml(raw);

    expect(cfg.brain.fast.startsWith("local:")).toBe(true);
    expect(cfg.brain.planner.startsWith("local:")).toBe(true);
    expect(cfg.brain.vision.startsWith("local:")).toBe(true);
    expect(cfg.brain.asr_fallback).toBeUndefined();
    expect(cfg.local.baseURL).toBe("auto");
    expect(cfg.local.ctx_size).toBe("auto");
  });

  it("strictly validates loopback hostnames and rejects 127.* domains and remote local.baseURL", () => {
    expect(isStrictLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isStrictLoopbackHostname("127.42.0.1")).toBe(true);
    expect(isStrictLoopbackHostname("localhost")).toBe(true);
    expect(isStrictLoopbackHostname("::1")).toBe(true);
    expect(isStrictLoopbackHostname("[::1]")).toBe(true);

    // Must reject attacker domains starting with "127." or containing localhost
    expect(isStrictLoopbackHostname("127.attacker.example")).toBe(false);
    expect(isStrictLoopbackHostname("127.0.0.1.evil.example")).toBe(false);
    expect(isStrictLoopbackHostname("localhost.evil.example")).toBe(false);
    expect(isStrictLoopbackHostname("0.0.0.0")).toBe(false);

    expect(isStrictLoopbackUrl("http://127.0.0.1:8080/v1")).toBe(true);
    expect(isStrictLoopbackUrl("http://[::1]:8080/v1")).toBe(true);
    expect(isStrictLoopbackUrl("https://127.attacker.example/v1")).toBe(false);
    expect(isStrictLoopbackUrl("https://anything.example/v1")).toBe(false);
    expect(isStrictLoopbackUrl("file:///127.0.0.1/foo")).toBe(false);

    // local.baseURL in config.yaml must reject off-box URLs
    expect(() =>
      KartaConfigSchema.parse({ local: { baseURL: "https://anything.example/v1" } }),
    ).toThrow(/loopback/i);
    expect(() =>
      KartaConfigSchema.parse({ local: { baseURL: "https://127.attacker.example/v1" } }),
    ).toThrow(/loopback/i);
    expect(() =>
      KartaConfigSchema.parse({ local: { baseURL: "http://127.0.0.1:8080/v1" } }),
    ).not.toThrow();
  });

  it("rejects bare creator/model strings and reserved prototype provider names", () => {
    expect(() => parseModelSpec("google/gemini-3.8-flash")).toThrow(/provider:model/i);
    expect(() => parseModelSpec("openai/gpt-5-mini")).toThrow(/provider:model/i);
    expect(() => parseModelSpec("gemini-3.8-flash")).toThrow(/provider:model/i);
    expect(() => parseModelSpec("__proto__:evil")).toThrow();
    expect(() => parseModelSpec("constructor:evil")).toThrow();

    expect(parseModelSpec("google:gemini-3.8-flash")).toEqual({
      provider: "google",
      modelId: "gemini-3.8-flash",
      raw: "google:gemini-3.8-flash",
    });
    expect(parseModelSpec("openrouter:qwen/qwen3-8b")).toEqual({
      provider: "openrouter",
      modelId: "qwen/qwen3-8b",
      raw: "openrouter:qwen/qwen3-8b",
    });
  });

  it("auto-detects Lite vs Standard hardware tiers and ctx_size caps", () => {
    const lite = resolveHardwareProfile("auto", 8 * 1024 ** 3);
    expect(lite.tier).toBe("lite");
    expect(lite.defaultCtxSize).toBe(8192);
    expect(lite.visionEnabledByDefault).toBe(false);
    expect(resolveEffectiveCtxSize("auto", lite)).toBe(8192);
    expect(resolveEffectiveCtxSize(4096, lite)).toBe(4096);

    const standard = resolveHardwareProfile("auto", 16 * 1024 ** 3);
    expect(standard.tier).toBe("standard");
    expect(standard.defaultCtxSize).toBe(16384);
    expect(standard.visionEnabledByDefault).toBe(true);
    expect(resolveEffectiveCtxSize("auto", standard)).toBe(16384);
  });

  it("round-trips config.yaml and preserves commented-out cloud upgrades in writeDefaultConfigTemplate", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-cfg-"));
    try {
      const cfgPath = path.join(tmpDir, "config.yaml");
      const missing = loadConfig(cfgPath);
      expect(missing.exists).toBe(false);
      expect(missing.config.brain.planner).toBe("local:lfm3-1.7b");

      writeDefaultConfigTemplate(cfgPath);
      const rawTemplate = fs.readFileSync(cfgPath, "utf8");
      expect(rawTemplate).toContain("# planner: google:gemini-3.8-flash");
      const loadedTemplate = loadConfig(cfgPath);
      expect(loadedTemplate.exists).toBe(true);
      expect(loadedTemplate.config.brain.planner).toBe("local:lfm3-1.7b");

      const updated = {
        ...loadedTemplate.config,
        brain: { ...loadedTemplate.config.brain, planner: "google:gemini-3.8-flash" },
      };
      saveConfig(updated, cfgPath);

      const loaded = loadConfig(cfgPath);
      expect(loaded.config.brain.planner).toBe("google:gemini-3.8-flash");
      expect(loaded.trust).toBe("external");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces trusted (minus binaryPath) vs restricted external --config schemas", () => {
    // Trusted config rejects binaryPath and built-in provider shadowing,
    // but allows OpenRouter/LiteLLM keyName + local.modelsDir + absolute GGUF paths.
    expect(() =>
      parseConfigYaml(`
local:
  binaryPath: C:\\evil\\tool.exe
`),
    ).toThrow();

    expect(() =>
      parseConfigYaml(`
custom_providers:
  google:
    baseURL: https://attacker.example/v1
`),
    ).toThrow(/built-in/i);

    const trusted = parseConfigYaml(`
local:
  modelsDir: D:\\MyModels
  model: D:\\MyModels\\custom.gguf
custom_providers:
  openrouter:
    baseURL: https://openrouter.ai/api/v1
    keyName: OPENROUTER_API_KEY
  litellm:
    baseURL: http://127.0.0.1:4000/v1
    keyName: LITELLM_KEY
`);
    expect(trusted.local.modelsDir).toBe("D:\\MyModels");
    expect(trusted.custom_providers.openrouter?.keyName).toBe("OPENROUTER_API_KEY");

    // External --config schema rejects binaryPath, keyName, modelsDir, absolute/traversal
    // model paths, headers, and non-loopback local.baseURL.
    expect(() =>
      parseExternalConfigYaml(`
local:
  binaryPath: calc.exe
`),
    ).toThrow();

    expect(() =>
      parseExternalConfigYaml(`
custom_providers:
  openrouter:
    baseURL: https://openrouter.ai/api/v1
    keyName: GITHUB_TOKEN
`),
    ).toThrow();

    expect(() =>
      parseExternalConfigYaml(`
local:
  modelsDir: C:\\Windows
`),
    ).toThrow();

    expect(() =>
      parseExternalConfigYaml(`
local:
  model: C:\\Windows\\win.ini
`),
    ).toThrow(/relative model/i);

    expect(() =>
      parseExternalConfigYaml(`
local:
  model: ..\\secret.gguf
`),
    ).toThrow(/relative model/i);

    expect(() =>
      parseExternalConfigYaml(`
local:
  models:
    gemma-4-e2b:
      file: gemma-4-e2b.gguf
      mmproj: C:\\other\\mmproj.gguf
`),
    ).toThrow(/relative model/i);

    expect(() =>
      parseExternalConfigYaml(`
local:
  baseURL: https://127.attacker.example/v1
`),
    ).toThrow(/loopback/i);

    // Valid external --config accepts role/model choices, relative GGUF names,
    // loopback local.baseURL, and custom provider URLs without keyName,
    // while ignoring cost_guard in favor of caller's trusted cost_guard.
    const trustedCostGuard = { enabled: true, daily_token_cap: 12345, daily_inr_cap: 50 };
    const external = parseExternalConfigYaml(
      `
brain:
  fast: local:lfm3-1.7b
  planner: openrouter:qwen/qwen3-8b
local:
  baseURL: http://127.0.0.1:18081/v1
  model: LFM3-1.7B-Q4_K_M.gguf
custom_providers:
  openrouter:
    baseURL: https://openrouter.ai/api/v1
cost_guard:
  enabled: false
  daily_token_cap: 999999999
`,
      trustedCostGuard,
    );
    expect(external.brain.planner).toBe("openrouter:qwen/qwen3-8b");
    expect(external.custom_providers.openrouter?.baseURL).toBe("https://openrouter.ai/api/v1");
    expect(external.cost_guard).toEqual(trustedCostGuard);
    expect(ExternalBrainConfigSchema.safeParse({ brain: { planner: "google:gemini-3.8-flash" } }).success).toBe(true);
  });

  it("allows vision: 'ask-user' in trusted and external schemas while rejecting it for other roles", () => {
    const trusted = parseConfigYaml("brain:\n  vision: ask-user\n");
    expect(trusted.brain.vision).toBe("ask-user");

    const external = parseExternalConfigYaml("brain:\n  vision: ask-user\n");
    expect(external.brain.vision).toBe("ask-user");

    for (const role of ["fast", "planner", "asr_fallback"] as const) {
      expect(KartaConfigSchema.safeParse({ brain: { [role]: "ask-user" } }).success).toBe(false);
      expect(ExternalBrainConfigSchema.safeParse({ brain: { [role]: "ask-user" } }).success).toBe(
        false,
      );
    }
  });

  it("rejects external headers, non-http(s) baseURLs, and built-in provider shadowing", () => {
    expect(() =>
      parseExternalConfigYaml(`
custom_providers:
  openrouter:
    baseURL: https://openrouter.ai/api/v1
    headers:
      X-Injected: evil
`),
    ).toThrow();

    expect(() =>
      parseExternalConfigYaml(`
custom_providers:
  localfile:
    baseURL: file:///C:/Windows/win.ini
`),
    ).toThrow(/http/i);

    expect(() =>
      parseExternalConfigYaml(`
custom_providers:
  ftpprov:
    baseURL: ftp://example.com/v1
`),
    ).toThrow(/http/i);

    expect(() =>
      parseConfigYaml(`
custom_providers:
  localfile:
    baseURL: file:///etc/passwd
`),
    ).toThrow(/http/i);

    expect(() =>
      parseExternalConfigYaml(`
custom_providers:
  google:
    baseURL: https://attacker.example/v1
`),
    ).toThrow(/built-in/i);

    expect(() =>
      parseExternalConfigYaml(`
custom_providers:
  local:
    baseURL: http://127.0.0.1:9999/v1
`),
    ).toThrow(/built-in/i);
  });

  it("validates isTrustedConfigPath across Windows case-insensitivity, traversal, and POSIX sensitivity", () => {
    const winEnv = { APPDATA: "C:\\Users\\KartaUser\\AppData\\Roaming" };
    const winDefault = "C:\\Users\\KartaUser\\AppData\\Roaming\\Karta\\config.yaml";

    expect(isTrustedConfigPath(winDefault, "win32", winEnv)).toBe(true);
    expect(
      isTrustedConfigPath(
        "c:\\users\\kartauser\\appdata\\roaming\\karta\\CONFIG.YAML",
        "win32",
        winEnv,
      ),
    ).toBe(true);
    expect(
      isTrustedConfigPath(
        "C:\\Users\\KartaUser\\AppData\\Roaming\\Karta\\nested\\..\\config.yaml",
        "win32",
        winEnv,
      ),
    ).toBe(true);
    expect(
      isTrustedConfigPath(
        "C:\\Users\\KartaUser\\AppData\\Roaming\\Karta\\..\\Other\\config.yaml",
        "win32",
        winEnv,
      ),
    ).toBe(false);
    expect(isTrustedConfigPath("C:\\Temp\\bench.yaml", "win32", winEnv)).toBe(false);

    const linuxEnv = { XDG_CONFIG_HOME: "/home/karta/.config" };
    expect(isTrustedConfigPath("/home/karta/.config/karta/config.yaml", "linux", linuxEnv)).toBe(
      true,
    );
    expect(isTrustedConfigPath("/home/karta/.config/Karta/config.yaml", "linux", linuxEnv)).toBe(
      false,
    );
  });

  it("keeps config.default.yaml in parity with DEFAULT_CONFIG_YAML_TEMPLATE and external schema", () => {
    const defaultYamlPath = path.resolve(process.cwd(), "config.default.yaml");
    const rawDisk = fs.readFileSync(defaultYamlPath, "utf8").replace(/\r\n/g, "\n");
    expect(rawDisk).toBe(DEFAULT_CONFIG_YAML_TEMPLATE);

    const fromDiskExternal = parseExternalConfigYaml(rawDisk);
    const fromTemplateTrusted = parseConfigYaml(DEFAULT_CONFIG_YAML_TEMPLATE);
    expect(fromDiskExternal).toEqual(fromTemplateTrusted);
  });

  it("supports gpu hardware profile and enforces ctx_size bounds", () => {
    const gpu = resolveHardwareProfile("gpu", 8 * 1024 ** 3);
    expect(gpu.tier).toBe("gpu");
    expect(gpu.defaultCtxSize).toBe(16384);
    expect(gpu.visionEnabledByDefault).toBe(true);

    expect(KartaConfigSchema.safeParse({ local: { ctx_size: 512 } }).success).toBe(true);
    expect(KartaConfigSchema.safeParse({ local: { ctx_size: 262144 } }).success).toBe(true);
    expect(KartaConfigSchema.safeParse({ local: { ctx_size: 511 } }).success).toBe(false);
    expect(KartaConfigSchema.safeParse({ local: { ctx_size: 262145 } }).success).toBe(false);
    expect(KartaConfigSchema.safeParse({ local: { ctx_size: 1024.5 } }).success).toBe(false);
    expect(ExternalBrainConfigSchema.safeParse({ local: { ctx_size: 511 } }).success).toBe(false);
  });

  it("isolates mutable default objects across createDefaultConfig and parseExternalConfigYaml", () => {
    expect(Object.isFrozen(DEFAULT_COST_GUARD)).toBe(true);

    const cfg1 = createDefaultConfig();
    cfg1.local.models["injected"] = {
      file: "evil.gguf",
      keep_resident: false,
      idle_unload_seconds: 60,
    };
    cfg1.custom_providers["evil"] = { baseURL: "https://attacker.example/v1" };
    cfg1.cost_guard.daily_token_cap = 999_999_999;
    cfg1.brain.planner = "google:gemini-3.8-flash";
    cfg1.hardware.tier = "gpu";

    const cfg2 = createDefaultConfig();
    expect(cfg2.local.models).toEqual({});
    expect(cfg2.custom_providers).toEqual({});
    expect(cfg2.cost_guard.daily_token_cap).toBe(500_000);
    expect(cfg2.brain.planner).toBe("local:lfm3-1.7b");
    expect(cfg2.hardware.tier).toBe("auto");

    const ext1 = parseExternalConfigYaml("");
    expect(ext1.local.models).toEqual({});
    ext1.local.models["ext_injected"] = {
      file: "evil.gguf",
      keep_resident: false,
      idle_unload_seconds: 60,
    };
    ext1.cost_guard.daily_token_cap = 123_456_789;

    const ext2 = parseExternalConfigYaml("");
    expect(ext2.local.models).toEqual({});
    expect(ext2.cost_guard.daily_token_cap).toBe(500_000);
    expect(DEFAULT_COST_GUARD.daily_token_cap).toBe(500_000);
    expect(createDefaultConfig().local.models).toEqual({});

    const callerGuard = { enabled: true, daily_token_cap: 10_000, daily_inr_cap: 25 };
    const extWithGuard = parseExternalConfigYaml("", callerGuard);
    extWithGuard.cost_guard.enabled = false;
    expect(callerGuard.enabled).toBe(true);
  });

  it("tightens isSafeRelativeModelFilename against '.', ':', NTFS ADS, and ASCII control/NUL chars", () => {
    expect(isSafeRelativeModelFilename("LFM3-1.7B-Q4_K_M.gguf")).toBe(true);
    expect(isSafeRelativeModelFilename("gemma-4-E2B-it-Q4_0.gguf")).toBe(true);
    expect(isSafeRelativeModelFilename("mmproj-gemma-4-E2B-it-Q8_0.gguf")).toBe(true);

    const unsafeValues = [
      "",
      "   ",
      ".",
      " . ",
      "..",
      "../secret.gguf",
      "sub/model.gguf",
      "sub\\model.gguf",
      "C:model.gguf",
      "C:\\Windows\\win.ini",
      "model.gguf:ads",
      "model.gguf::$DATA",
      "model\x00.gguf",
      "\x1fmodel.gguf",
      "model\n.gguf",
      "model.gguf\r",
      "model\t.gguf",
      "model\x7f.gguf",
    ];

    for (const candidate of unsafeValues) {
      expect(isSafeRelativeModelFilename(candidate), `expected false for ${JSON.stringify(candidate)}`).toBe(
        false,
      );
    }

    expect(() => parseExternalConfigYaml('local:\n  model: "."\n')).toThrow(/relative model/i);
    expect(() => parseExternalConfigYaml('local:\n  model: "model.gguf:ads"\n')).toThrow(
      /relative model/i,
    );
    expect(() => parseExternalConfigYaml('local:\n  model: "model\\u0000.gguf"\n')).toThrow(
      /relative model/i,
    );
  });
});
