#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as p from "@clack/prompts";
import {
  AsrBackendSchema,
  BrainRoleSchema,
  BUILT_IN_PROVIDERS,
  buildCorePipeName,
  buildStopEventName,
  DEFAULT_VAULT_NAMESPACE,
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  getDefaultConfigPath,
  HardwareTierSchema,
  isTrustedConfigPath,
  loadConfig,
  LOCAL_MODEL_CATALOG,
  parseModelSpec,
  parseVaultTargetBinding,
  ProviderIdSchema,
  resolveEffectiveCtxSize,
  saveConfig,
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  writeDefaultConfigTemplate,
  type ApprovalHandler,
  type AsrBackend,
  type ClarifyHandler,
  type ConfigTrust,
  type DesktopSessionState,
  type HandoverHandler,
  type HardwareTier,
  type KartaConfig,
} from "@anvikta-labs/karta-shared";
import {
  createDefaultKeyStore,
  createKartaBrain,
  detectProviderKey,
  LlamaServerManager,
  maskSecret,
  runRoleContractTest,
  type KartaBrain,
  type KeyStore,
  type LocalEndpointConfig,
  type RoleContractReport,
} from "@anvikta-labs/karta-brain";
import {
  API_SETU_SANDBOX_DOMAIN,
  API_SETU_SANDBOX_SERVER_ID,
  API_SETU_SANDBOX_VAULT_KEYS,
  DEMO_GST_GSTIN_KA,
  DEMO_GST_IRN,
  DomainBoundMemoryVault,
  EdgeBrowserDriver,
  GST_SANDBOX_SERVER_ID,
  GST_SANDBOX_VAULT_KEYS,
  isNativeAddonAvailable,
  McpClientDriver,
  NativeHostClient,
  NativeVault,
  NIC_GST_SANDBOX_DOMAIN,
  OcrDriver,
  resolveNativeAddonPath,
  resolveNativeHostBinaryPath,
  signalStopEvent,
  verifyPipeDaclCurrentUserOnly,
  VoiceDriver,
} from "@anvikta-labs/karta-drivers";
import {
  isKillSwitchPhrase,
  normalizeAndExtractHinglishCommand,
} from "@anvikta-labs/karta-voice-nlu";
import { AuditLog } from "./audit-log.js";
import {
  loadCommunityBenchConfig,
  renderBenchReportMarkdown,
  runKartaBench,
  type BenchRunnerOptions,
  type KartaBenchReport,
  type OfficialBenchProfileId,
} from "./bench-runner.js";
import {
  BENCH_CATEGORIES,
  BenchCategorySchema,
  filterBenchTasks,
  getAllBenchTasks,
  summarizeBenchTaskCatalog,
  type BenchCategory,
} from "./bench-tasks.js";
import {
  CORE_DAEMON_VERSION,
  CoreDaemon,
  CorePipeRpcClient,
} from "./core-daemon.js";
import { runBrowserAgentTask } from "./executor.js";
import { runInteractiveAgentSession } from "./chat.js";
import { executeTwoStageKillSwitch } from "./kill-switch.js";
import { runSetupWizard } from "./setup.js";
import { runIntentTask } from "./task-runner.js";
import {
  DEFAULT_TASK_NAME,
  buildLogonTaskXml,
  queryLogonTaskStatus,
  registerLogonTask,
  unregisterLogonTask,
  validateLogonTaskXml,
} from "./task-scheduler.js";
import {
  detectHardwareTier,
  renderRecommendedConfigYaml,
  toSharedHardwareTierReport,
} from "./tier-detect.js";
import { VoiceApprovalController } from "./voice-approval.js";
import { parseVoiceIntent } from "./voice-pipeline.js";

export interface CliDependencies {
  createVoiceDriver?: (opts: {
    vaultNamespace?: string;
    gemmaAudioEndpoint?: string;
  }) => VoiceDriver;
  createOcrDriver?: (opts: { vaultNamespace?: string }) => OcrDriver;
  promptRecordSmokeTurn?: (
    index: number,
    total: number,
  ) => Promise<boolean> | boolean;
  brain?: KartaBrain;
  runBench?: (options: BenchRunnerOptions) => Promise<KartaBenchReport>;
  runLiveSmoke?: (opts: { json?: boolean }) => Promise<unknown>;
  runMcpDemo?: (opts: { json?: boolean }) => Promise<unknown>;
}

interface ParsedCliArgs {
  configPath?: string;
  roleFlag?: string;
  execute: boolean;
  headed: boolean;
  startUrl?: string;
  mode?: "auto" | "recipe" | "open_ended";
  maxSteps?: number;
  auditDbPath?: string;
  limit?: number;
  allowTargets: string[];
  vaultNamespace?: string;
  backend?: AsrBackend;
  count?: number;
  maxDurationMs?: number;
  gemmaEndpoint?: string;
  language?: string;
  noVad: boolean;
  noTts: boolean;
  json: boolean;
  force: boolean;
  yes: boolean;
  readFromStdin: boolean;
  help: boolean;
  version: boolean;
  pipeId?: string;
  stopEventId?: string;
  stateDir?: string;
  taskName?: string;
  nodeExe?: string;
  coreMjs?: string;
  tierOverride?: HardwareTier;
  botUsername?: string;
  targetPid?: number;
  writeConfig: boolean;
  benchProfile?: string;
  benchCategories?: string;
  benchTaskIds?: string;
  benchRuns?: number;
  outDir?: string;
  liveSmoke: boolean;
  debug: boolean;
  positionals: string[];
  error?: string;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readFlagValue(
  argv: string[],
  index: number,
  arg: string,
  flag: string,
): { matched: true; value: string; nextIndex: number } | { matched: true; missing: true } | { matched: false } {
  if (arg === flag) {
    const next = argv[index + 1];
    if (!next || next.startsWith("-")) {
      return { matched: true, missing: true };
    }
    return { matched: true, value: next, nextIndex: index + 1 };
  }
  if (arg.startsWith(`${flag}=`)) {
    const value = arg.slice(flag.length + 1);
    if (!value) {
      return { matched: true, missing: true };
    }
    return { matched: true, value, nextIndex: index };
  }
  return { matched: false };
}

function readPositiveIntFlag(
  argv: string[],
  index: number,
  arg: string,
  flag: string,
): { matched: true; value: number; nextIndex: number } | { matched: true; invalid: true } | { matched: false } {
  if (arg !== flag && !arg.startsWith(`${flag}=`)) {
    return { matched: false };
  }
  const eqIdx = arg.indexOf("=");
  const raw = eqIdx >= 0 ? arg.slice(eqIdx + 1) : argv[index + 1];
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) {
    return { matched: true, invalid: true };
  }
  return { matched: true, value: n, nextIndex: eqIdx < 0 ? index + 1 : index };
}

function parseCliArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    execute: false,
    headed: false,
    allowTargets: [],
    noVad: false,
    noTts: false,
    json: false,
    force: false,
    yes: false,
    readFromStdin: false,
    help: false,
    version: false,
    writeConfig: false,
    liveSmoke: false,
    debug: false,
    positionals: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      parsed.version = true;
      continue;
    }
    if (arg === "--token" || arg.startsWith("--token=")) {
      parsed.error =
        'Refusing bot token passed via "--token" CLI flag (avoids leaking tokens in process args and shell history). Omit --token for a muted prompt or pipe via "--stdin".';
      return parsed;
    }
    if (arg === "--value" || arg.startsWith("--value=")) {
      parsed.error =
        'Refusing secret passed via "--value" CLI flag (avoids leaking secrets in process args and shell history). Omit --value for an interactive masked prompt, or pipe via "--value-stdin".';
      return parsed;
    }
    if (arg === "--execute" || arg === "-x") {
      parsed.execute = true;
      continue;
    }
    if (arg === "--headed") {
      parsed.headed = true;
      continue;
    }
    if (arg === "--force") {
      parsed.force = true;
      continue;
    }
    if (arg === "--yes" || arg === "-y" || arg === "--defaults") {
      parsed.yes = true;
      continue;
    }
    if (arg === "--stdin" || arg === "--value-stdin") {
      parsed.readFromStdin = true;
      continue;
    }
    if (arg === "--no-vad") {
      parsed.noVad = true;
      continue;
    }
    if (arg === "--no-tts") {
      parsed.noTts = true;
      continue;
    }
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--write-config") {
      parsed.writeConfig = true;
      continue;
    }
    if (arg === "--live-smoke") {
      parsed.liveSmoke = true;
      continue;
    }
    if (arg === "--debug") {
      parsed.debug = true;
      continue;
    }

    const allowVal = readFlagValue(argv, i, arg, "--allow");
    if (allowVal.matched) {
      if ("missing" in allowVal) {
        parsed.error = "Missing value for --allow";
        return parsed;
      }
      for (const part of allowVal.value.split(",")) {
        const trimmed = part.trim();
        if (trimmed) parsed.allowTargets.push(trimmed);
      }
      i = allowVal.nextIndex;
      continue;
    }

    if (
      arg === "--vault-namespace" ||
      arg.startsWith("--vault-namespace=") ||
      arg === "--namespace" ||
      arg.startsWith("--namespace=")
    ) {
      const eqIdx = arg.indexOf("=");
      const val = eqIdx >= 0 ? arg.slice(eqIdx + 1) : argv[i + 1];
      if (!val || (eqIdx < 0 && val.startsWith("-"))) {
        parsed.error = `Missing value for ${eqIdx >= 0 ? arg.slice(0, eqIdx) : arg}`;
        return parsed;
      }
      parsed.vaultNamespace = val.trim();
      if (eqIdx < 0) i++;
      continue;
    }

    const simpleStringFlags: Array<{
      flag: string;
      trim?: boolean;
      assign: (v: string) => void;
    }> = [
      { flag: "--config", assign: (v) => { parsed.configPath = v; } },
      { flag: "--role", assign: (v) => { parsed.roleFlag = v; } },
      { flag: "--url", assign: (v) => { parsed.startUrl = v; } },
      { flag: "--audit-db", assign: (v) => { parsed.auditDbPath = v; } },
      { flag: "--gemma-endpoint", trim: true, assign: (v) => { parsed.gemmaEndpoint = v; } },
      { flag: "--language", trim: true, assign: (v) => { parsed.language = v; } },
      { flag: "--pipe-id", trim: true, assign: (v) => { parsed.pipeId = v; } },
      { flag: "--stop-event-id", trim: true, assign: (v) => { parsed.stopEventId = v; } },
      { flag: "--state-dir", trim: true, assign: (v) => { parsed.stateDir = v; } },
      { flag: "--task-name", trim: true, assign: (v) => { parsed.taskName = v; } },
      { flag: "--node-exe", trim: true, assign: (v) => { parsed.nodeExe = v; } },
      { flag: "--core-mjs", trim: true, assign: (v) => { parsed.coreMjs = v; } },
      { flag: "--bot", trim: true, assign: (v) => { parsed.botUsername = v; } },
      { flag: "--profile", trim: true, assign: (v) => { parsed.benchProfile = v.toLowerCase(); } },
      { flag: "--categories", trim: true, assign: (v) => { parsed.benchCategories = v; } },
      { flag: "--task-ids", trim: true, assign: (v) => { parsed.benchTaskIds = v; } },
      { flag: "--out", trim: true, assign: (v) => { parsed.outDir = v; } },
    ];
    let matchedSimpleFlag = false;
    for (const spec of simpleStringFlags) {
      const res = readFlagValue(argv, i, arg, spec.flag);
      if (!res.matched) continue;
      if ("missing" in res) {
        parsed.error = `Missing value for ${spec.flag}`;
        return parsed;
      }
      spec.assign(spec.trim ? res.value.trim() : res.value);
      i = res.nextIndex;
      matchedSimpleFlag = true;
      break;
    }
    if (matchedSimpleFlag) continue;

    const modeVal = readFlagValue(argv, i, arg, "--mode");
    if (modeVal.matched) {
      if ("missing" in modeVal) {
        parsed.error = "Missing value for --mode";
        return parsed;
      }
      if (modeVal.value !== "auto" && modeVal.value !== "recipe" && modeVal.value !== "open_ended") {
        parsed.error = `Invalid value for --mode: "${modeVal.value}" (expected auto|recipe|open_ended)`;
        return parsed;
      }
      parsed.mode = modeVal.value;
      i = modeVal.nextIndex;
      continue;
    }

    const backendVal = readFlagValue(argv, i, arg, "--backend");
    if (backendVal.matched) {
      if ("missing" in backendVal) {
        parsed.error = "Missing value for --backend";
        return parsed;
      }
      const checked = AsrBackendSchema.safeParse(backendVal.value.trim());
      if (!checked.success) {
        parsed.error = `Invalid value for --backend: "${backendVal.value}" (expected whisper-hinglish-swift|indicconformer-hi-onnx|gemma-4-e2b-audio)`;
        return parsed;
      }
      parsed.backend = checked.data;
      i = backendVal.nextIndex;
      continue;
    }

    const intFlags: Array<{
      flag: string;
      hint: string;
      assign: (n: number) => void;
    }> = [
      { flag: "--max-steps", hint: "expected positive integer", assign: (n) => { parsed.maxSteps = n; } },
      { flag: "--limit", hint: "expected positive integer", assign: (n) => { parsed.limit = n; } },
      { flag: "--count", hint: "expected positive integer", assign: (n) => { parsed.count = n; } },
      { flag: "--max-duration-ms", hint: "expected positive integer", assign: (n) => { parsed.maxDurationMs = n; } },
      { flag: "--pid", hint: "expected positive integer", assign: (n) => { parsed.targetPid = n; } },
    ];
    let matchedIntFlag = false;
    for (const spec of intFlags) {
      const res = readPositiveIntFlag(argv, i, arg, spec.flag);
      if (!res.matched) continue;
      if ("invalid" in res) {
        parsed.error = `Invalid value for ${spec.flag} (${spec.hint})`;
        return parsed;
      }
      spec.assign(res.value);
      i = res.nextIndex;
      matchedIntFlag = true;
      break;
    }
    if (matchedIntFlag) continue;

    if (
      arg === "--override" ||
      arg.startsWith("--override=") ||
      arg === "--tier" ||
      arg.startsWith("--tier=")
    ) {
      const eqIdx = arg.indexOf("=");
      const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
      const val = eqIdx >= 0 ? arg.slice(eqIdx + 1) : argv[i + 1];
      const checked = HardwareTierSchema.safeParse(val?.trim());
      if (!checked.success) {
        parsed.error = `Invalid value for ${flagName}: "${val ?? ""}" (expected auto|lite|standard|gpu)`;
        return parsed;
      }
      parsed.tierOverride = checked.data;
      if (eqIdx < 0) i++;
      continue;
    }

    const runsVal = readPositiveIntFlag(argv, i, arg, "--runs");
    if (runsVal.matched) {
      if ("invalid" in runsVal || runsVal.value > 10) {
        parsed.error = "Invalid value for --runs (expected integer between 1 and 10)";
        return parsed;
      }
      parsed.benchRuns = runsVal.value;
      i = runsVal.nextIndex;
      continue;
    }

    if (arg.startsWith("--")) {
      continue;
    }
    parsed.positionals.push(arg);
  }
  return parsed;
}

function printHelp(): void {
  console.log(`Karta — open-source, Hindi-first, local-first computer-use agent

Usage:
  karta                                                      Start interactive conversational agent (in a terminal)
  karta start ["<instruction>"]                              Start interactive agent (optionally with an initial prompt)
  karta setup [--config <path>]                              Interactive setup wizard (llama-server, models, keys, test)
  karta init [--yes] [--config <path>] [--force]             Interactive setup in TTY, or write local-only default config.yaml
  karta daemon [start|status|stop] [--pipe-id <id>]          Run or control the headless Core JSON-RPC named-pipe daemon (§1.1–1.3)
  karta tier [detect] [--override lite|standard|gpu]         Detect hardware tier (Lite 8 GB / Standard 16 GB / GPU) & RAM budget (§2.5)
  karta service <status|register|unregister|xml>             Manage interactive-session Windows Task Scheduler logon task (§1.1)
  karta telegram <status|pair|unpair|screenshots|set-token>  Manage Telegram remote pairing, privacy notice & vault bot token (§5.5)
  karta brain status [--config <path>]                       Show tier, ctx_size, providers, role routing
  karta brain set <role> <provider:model|ask-user>           Assign a model to fast|planner|vision|asr_fallback
  karta brain test [--role <role>] [--config <path>]         Run tool-call, JSON schema & Hinglish checks
  karta keys set <provider> [--stdin]                        Store API key in Windows Credential Manager (muted prompt)
  karta keys list                                            Show detected keys (masked; never prints secrets)
  karta keys delete <provider>                               Remove API key from Windows Credential Manager
  karta vault set <key> --allow <domainOrApp> [--value-stdin] Store domain/app-bound secret in DPAPI vault (hidden prompt/stdin)
  karta vault list                                           List vault entry metadata & domain/app bindings (never secrets)
  karta vault delete <key>                                   Remove a secret from the DPAPI vault
  karta host status                                          Check karta-native-host health, pipe DACL, and locked-PC session state
  karta voice status                                         Show audio devices, VAD/ASR/TTS load state, RSS MB, and playback interlock
  karta voice transcribe <wavPath> [--backend <id>]          Transcribe a WAV file via Silero VAD + Hinglish ASR + NLU
  karta voice record-smoke [--count 3]                       Interactive 3–4 command push-to-talk voice smoke tester (§10)
  karta ocr check                                            Check Windows Hindi OCR language pack (Language.Basic~~~hi-IN)
  karta ocr read <pngPath> [--language hi-IN|en-US]          Run local Windows.Media.Ocr on a PNG (with §5.1/§5.2 safety guards)
  karta models list                                          List recommended local GGUFs with licence badges
  karta run "<hinglish command>" [--role planner]            Parse & plan a command with active brain config
  karta run "<command>" --execute [--url <url>] [--headed]   Execute command in isolated System Edge with safety gates & SQLite audit
  karta bench [--profile a-lite|a-std|b-lite|all] [--config <yaml>] [--categories <csv>] [--runs 1|3] [--out <dir>] [--json] [--live-smoke]
                                                             Run Karta's 90-task benchmark suite (or non-headline --live-smoke track) (§7.1–7.2)
  karta mcp demo [--json]                                    Run GST NIC e-Invoice & API Setu stdio MCP sandbox security demo (§5.3, §7.2)
  karta audit list [--limit N] [--audit-db <path>]           List recent audited agent runs from SQLite audit log
  karta audit show <taskId> [--audit-db <path>]              Show full step-by-step audit trace for a task
`);
}

async function readStdinSecret(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function promptSecretMuted(promptText: string, forceStdin: boolean): Promise<string> {
  if (forceStdin || !process.stdin.isTTY) {
    return readStdinSecret();
  }

  return new Promise<string>((resolve, reject) => {
    const { stdin, stdout } = process;
    const wasRaw = Boolean(stdin.isRaw);
    let value = "";

    const cleanup = () => {
      stdin.removeListener("data", onData);
      if (typeof stdin.setRawMode === "function") stdin.setRawMode(wasRaw);
      stdin.pause();
    };

    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdout.write("\n");
          cleanup();
          resolve(value.trim());
          return;
        }
        if (ch === "\u0003") {
          stdout.write("\n");
          cleanup();
          reject(new Error("Aborted."));
          return;
        }
        if (ch === "\u0008" || ch === "\u007f") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };

    stdout.write(promptText);
    if (typeof stdin.setRawMode === "function") stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

interface LoadedCliConfig {
  config: KartaConfig;
  path: string;
  exists: boolean;
  trust: ConfigTrust;
  trustedCustomProviderOrigins: Map<string, string>;
}

function loadCliConfig(configPath: string): LoadedCliConfig {
  const trustedCustomProviderOrigins = new Map<string, string>();
  if (isTrustedConfigPath(configPath)) {
    return { ...loadConfig(configPath, { trust: "trusted" }), trustedCustomProviderOrigins };
  }

  const trusted = loadConfig(getDefaultConfigPath(), { trust: "trusted" });
  for (const [id, cfg] of Object.entries(trusted.config.custom_providers)) {
    trustedCustomProviderOrigins.set(id.toLowerCase(), new URL(cfg.baseURL).origin);
  }

  return {
    ...loadConfig(configPath, {
      trust: "external",
      trustedCostGuard: trusted.config.cost_guard,
    }),
    trustedCustomProviderOrigins,
  };
}

function printModelsList(): number {
  console.log("Recommended Local Models (Karta never bundles model weights):\n");
  for (const m of LOCAL_MODEL_CATALOG) {
    console.log(`  ${m.id.padEnd(14)} ${m.displayName}`);
    console.log(`    File:    ${m.ggufFile}${m.mmprojFile ? ` + ${m.mmprojFile}` : ""}`);
    console.log(`    Roles:   ${m.roles.join(", ")} | Min tier: ${m.minTier} | RAM: ${m.approxRamGb}`);
    console.log(`    Licence: [${m.licenseBadge}] ${m.licenseUrl}`);
    console.log(
      `    Gate:    ${m.requiresDownloadAcceptance ? "One-time licence acceptance required before downloading" : "None"}`,
    );
    console.log(`    Notes:   ${m.notes}\n`);
  }
  console.log("Note: User-supplied GGUF files already on disk require no licence download gate.");
  return 0;
}

async function handleKeys(
  sub: string | undefined,
  rest: string[],
  configPath: string,
  readFromStdin: boolean,
  keyStore: KeyStore,
): Promise<number> {
  if (sub === "set") {
    const rawProvider = rest[0];
    if (!rawProvider) {
      console.error("Usage: karta keys set <provider> [--stdin]");
      return 1;
    }
    if (rest[1]) {
      console.error(
        'Refusing API key passed as a CLI argument (avoids saving secrets to shell history). Run "karta keys set <provider>" for a muted prompt, or pipe via "--stdin".',
      );
      return 1;
    }
    const provider = ProviderIdSchema.parse(rawProvider.trim()).toLowerCase();
    const secret = await promptSecretMuted(
      `Enter API key for ${provider} (input hidden): `,
      readFromStdin,
    );
    if (!secret) {
      console.error("No API key provided.");
      return 1;
    }
    keyStore.set(provider, secret);
    console.log(
      `Stored API key for "${provider}" in Windows Credential Manager (${maskSecret(secret)}).`,
    );
    return 0;
  }

  if (sub === "delete" || sub === "remove") {
    const rawProvider = rest[0];
    if (!rawProvider) {
      console.error("Usage: karta keys delete <provider>");
      return 1;
    }
    const provider = ProviderIdSchema.parse(rawProvider.trim()).toLowerCase();
    const deleted = keyStore.delete(provider);
    console.log(
      deleted
        ? `Deleted stored credential for "${provider}".`
        : `No stored credential found for "${provider}".`,
    );
    return 0;
  }

  if (sub === "list") {
    const { config, trust } = loadCliConfig(configPath);
    const providerIds = new Set<string>([
      ...BUILT_IN_PROVIDERS.map((p) => p.id),
      ...Object.keys(config.custom_providers),
      ...keyStore.listProviders(),
    ]);
    console.log("API Key Detection Status:\n");
    for (const id of [...providerIds].sort()) {
      const customCfg =
        trust === "trusted" && Object.hasOwn(config.custom_providers, id)
          ? config.custom_providers[id]
          : undefined;
      const found = detectProviderKey(id, { keyStore, customProvider: customCfg });
      console.log(
        found
          ? `  ${id.padEnd(14)} SET (${found.source}: ${found.sourceDetail}, ${maskSecret(found.key)})`
          : `  ${id.padEnd(14)} not set (no network calls will be made)`,
      );
    }
    return 0;
  }

  console.error("Usage: karta keys <set|list|delete> ...");
  return 1;
}

async function handleBrain(
  sub: string | undefined,
  rest: string[],
  configPath: string,
  roleFlag: string | undefined,
  keyStore: KeyStore,
): Promise<number> {
  const { config, exists, trust, trustedCustomProviderOrigins } = loadCliConfig(configPath);

  if (sub === "set") {
    const [rawRole, rawModel] = rest;
    if (!rawRole || !rawModel) {
      console.error("Usage: karta brain set <fast|planner|vision|asr_fallback> <provider:model|ask-user>");
      return 1;
    }
    const role = BrainRoleSchema.parse(rawRole);
    const nextValue =
      role === "vision" && rawModel.trim().toLowerCase() === "ask-user"
        ? "ask-user"
        : parseModelSpec(rawModel).raw;
    saveConfig({ ...config, brain: { ...config.brain, [role]: nextValue } }, configPath);
    console.log(`Updated brain.${role} = ${nextValue} in ${configPath}`);
    return 0;
  }

  if (sub === "status") {
    const brain = createKartaBrain({
      config,
      keyStore,
      configTrust: trust,
      trustedCustomProviderOrigins,
    });
    const ctxSize = resolveEffectiveCtxSize(config.local.ctx_size, brain.hardware);
    const totals = brain.usage.getTotals();
    const cfgState = !exists
      ? "default local-only"
      : trust === "external"
        ? "loaded — external restricted schema"
        : "loaded — trusted";
    console.log(`Config:    ${configPath} (${cfgState})`);
    console.log(
      `Hardware:  tier=${brain.hardware.tier} (${brain.hardware.totalRamGb} GB RAM, llama-server --ctx-size ${ctxSize})`,
    );
    console.log(
      `Mode:      ${brain.isLocalOnly ? "LOCAL-ONLY (zero cloud keys active)" : "LOCAL + CLOUD"}`,
    );
    console.log(`Providers: ${brain.registeredProviders.join(", ")}`);
    console.log(
      `Usage:     ${totals.date} — ${totals.totalTokens} tokens, ₹${totals.totalInr.toFixed(2)} (${config.cost_guard.enabled ? `cap: ${config.cost_guard.daily_token_cap} tok / ₹${config.cost_guard.daily_inr_cap}` : "cost guard off"})`,
    );
    console.log("\nRoles:");
    for (const role of ["fast", "planner", "vision", "asr_fallback"] as const) {
      const res = brain.resolveRole(role);
      const fb = res.fallbackUsed ? ` [fallback: ${res.fallbackReason}]` : "";
      console.log(
        `  ${role.padEnd(13)} -> ${(res.effectiveSpec || "(disabled)").padEnd(28)} mode=${res.mode}${fb}`,
      );
    }
    return 0;
  }

  if (sub === "test") {
    const roles = roleFlag
      ? [BrainRoleSchema.parse(roleFlag)]
      : (["fast", "planner", "vision"] as const);
    return executeBrainTest(configPath, roles, keyStore);
  }

  console.error("Usage: karta brain <status|set|test> ...");
  return 1;
}

async function executeBrainTest(
  configPath: string,
  roles: readonly ("fast" | "planner" | "vision" | "asr_fallback")[],
  keyStore: KeyStore,
): Promise<number> {
  const { config, trust, trustedCustomProviderOrigins } = loadCliConfig(configPath);
  const previewBrain = createKartaBrain({
    config,
    keyStore,
    configTrust: trust,
    trustedCustomProviderOrigins,
  });
  const llama = new LlamaServerManager(config.local, {
    hardwareProfile: previewBrain.hardware,
    configTrust: trust,
  });
  const localEndpoints: Record<string, LocalEndpointConfig> = Object.create(null);
  const startupErrors = new Map<string, string>();

  try {
    const uniqueLocalAliases = new Set<string>();
    for (const r of roles) {
      const res = previewBrain.resolveRole(r);
      if (res.mode === "model" && res.provider === "local" && res.modelId) {
        uniqueLocalAliases.add(res.modelId);
      }
    }

    for (const alias of uniqueLocalAliases) {
      try {
        const started = await llama.start({ modelAlias: alias });
        localEndpoints[alias] = { baseURL: started.baseURL, apiKey: started.apiKey };
      } catch (err) {
        startupErrors.set(alias, err instanceof Error ? err.message : String(err));
      }
    }

    const brain = createKartaBrain({
      config,
      keyStore,
      localEndpoints,
      configTrust: trust,
      trustedCustomProviderOrigins,
    });
    const reports: RoleContractReport[] = [];

    for (const role of roles) {
      const previewRes = previewBrain.resolveRole(role);
      if (
        previewRes.mode === "model" &&
        previewRes.provider === "local" &&
        startupErrors.has(previewRes.modelId)
      ) {
        reports.push({
          role,
          resolution: previewRes,
          skipped: false,
          passed: false,
          checks: [
            {
              name: "json_schema",
              passed: false,
              durationMs: 0,
              detail: `Failed to start local server for "${previewRes.modelId}": ${startupErrors.get(previewRes.modelId)}`,
            },
          ],
        });
        continue;
      }
      reports.push(await runRoleContractTest(brain, role));
    }

    let allPassed = true;
    for (const rep of reports) {
      if (rep.skipped) {
        const specLabel = rep.resolution.effectiveSpec || "disabled";
        const reason = rep.resolution.fallbackReason ?? rep.resolution.mode;
        const detail = reason && reason !== specLabel ? `${specLabel} — ${reason}` : specLabel;
        console.log(`[SKIP] ${rep.role} (${detail})`);
        continue;
      }
      if (!rep.passed) allPassed = false;
      const fb = rep.resolution.fallbackUsed ? ` (fallback: ${rep.resolution.fallbackReason})` : "";
      console.log(`[${rep.passed ? "PASS" : "FAIL"}] ${rep.role} -> ${rep.resolution.effectiveSpec}${fb}`);
      for (const check of rep.checks) {
        console.log(
          `   ${check.passed ? "✓" : "✗"} ${check.name.padEnd(16)} (${check.durationMs}ms) ${check.detail}`,
        );
      }
    }
    return allPassed ? 0 : 1;
  } finally {
    llama.stopAll();
  }
}

function resolveAuditDbPath(configPath: string, explicitAuditDbPath?: string): string {
  if (explicitAuditDbPath) return path.resolve(explicitAuditDbPath);
  return path.join(path.dirname(path.resolve(configPath)), "audit.sqlite");
}

function createInteractiveApprovalHandler(): ApprovalHandler {
  return async (request) => {
    const respondedAt = new Date().toISOString();
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      return {
        approved: false,
        channel: "cli",
        reason: "Non-interactive terminal cannot approve T2/T3 action (fail-closed).",
        respondedAt,
      };
    }

    p.note(
      [
        `Tier:    ${request.tier}`,
        `Action:  ${request.action.type}`,
        ...(request.targetDescription ? [`Target:  ${request.targetDescription}`] : []),
        ...(request.url ? [`URL:     ${request.url}`] : []),
        `Reason:  ${request.reason}`,
      ].join("\n"),
      `${request.tier} Approval Required`,
    );

    const confirmed = await p.confirm({
      message: request.summaryHinglish,
      initialValue: false,
    });

    if (p.isCancel(confirmed) || !confirmed) {
      return {
        approved: false,
        channel: "cli",
        reason: "User declined T2/T3 approval in CLI.",
        respondedAt: new Date().toISOString(),
      };
    }

    return {
      approved: true,
      channel: "cli",
      respondedAt: new Date().toISOString(),
    };
  };
}

function createInteractiveHandoverHandler(): HandoverHandler {
  return async (detection) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      return "abort";
    }
    p.log.warn(`[HANDOVER: ${detection.reason.toUpperCase()}] ${detection.message}`);
    const cont = await p.confirm({
      message: "Kya aapne PC par yeh step poora kar liya? ('Yes' to continue, 'No' to pause/stop)",
      initialValue: false,
    });
    if (p.isCancel(cont) || !cont) return "abort";
    return "continue";
  };
}

function createInteractiveClarifyHandler(): ClarifyHandler {
  return async (questionHinglish) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      return null;
    }
    const answer = await p.text({
      message: questionHinglish,
      placeholder: "Jawab likhein (Enter to cancel)",
    });
    if (p.isCancel(answer)) return null;
    const trimmed = String(answer ?? "").trim();
    return trimmed.length > 0 ? trimmed : null;
  };
}

async function handleRunExecute(
  commandText: string,
  configPath: string,
  parsed: ParsedCliArgs,
  keyStore: KeyStore,
): Promise<number> {
  const { config, trust, trustedCustomProviderOrigins } = loadCliConfig(configPath);
  const previewBrain = createKartaBrain({
    config,
    keyStore,
    configTrust: trust,
    trustedCustomProviderOrigins,
  });
  const llama = new LlamaServerManager(config.local, {
    hardwareProfile: previewBrain.hardware,
    configTrust: trust,
  });
  const auditDbPath = resolveAuditDbPath(configPath, parsed.auditDbPath);
  const auditLog = new AuditLog(auditDbPath);
  let driver: EdgeBrowserDriver | undefined;

  try {
    if (isKillSwitchPhrase(commandText)) {
      const result = await runBrowserAgentTask({
        command: commandText,
        brain: previewBrain,
        auditLog,
      });
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }

    const uniqueLocalAliases = new Set<string>();
    for (const r of ["fast", "planner"] as const) {
      const res = previewBrain.resolveRole(r);
      if (res.mode === "model" && res.provider === "local" && res.modelId) {
        uniqueLocalAliases.add(res.modelId);
      }
    }

    const localEndpoints: Record<string, LocalEndpointConfig> = Object.create(null);
    for (const alias of uniqueLocalAliases) {
      const started = await llama.start({ modelAlias: alias });
      localEndpoints[alias] = { baseURL: started.baseURL, apiKey: started.apiKey };
    }

    const brain = createKartaBrain({
      config,
      keyStore,
      localEndpoints,
      configTrust: trust,
      trustedCustomProviderOrigins,
    });

    driver = new EdgeBrowserDriver({ headless: !parsed.headed });
    await driver.launch();
    const result = await runBrowserAgentTask({
      command: commandText,
      brain,
      driver,
      auditLog,
      startUrl: parsed.startUrl,
      mode: parsed.mode ?? "auto",
      maxSteps: parsed.maxSteps ?? 0,
      approvalHandler: createInteractiveApprovalHandler(),
      handoverHandler: createInteractiveHandoverHandler(),
      clarifyHandler: createInteractiveClarifyHandler(),
      onStep: (ev) => {
        const tierBadge = ev.tier ? ` [${ev.tier}]` : "";
        console.log(`[step ${ev.stepIndex}] (${ev.phase})${tierBadge} ${ev.summary}`);
      },
    });

    console.log(JSON.stringify(result, null, 2));
    if (result.upgradeTip) console.log(`\n${result.upgradeTip}`);
    console.log(`\nAudit taskId: ${result.taskId} (${auditDbPath})`);
    return result.status === "completed" || result.status === "handover" ? 0 : 1;
  } finally {
    if (driver) {
      await driver.close().catch(() => undefined);
    }
    auditLog.close();
    llama.stopAll();
  }
}

async function handleRun(
  commandText: string,
  configPath: string,
  parsed: ParsedCliArgs,
  keyStore: KeyStore,
): Promise<number> {
  if (!commandText) {
    console.error(
      'Usage: karta run "<hinglish command>" [--role planner|fast] [--execute] [--url <url>] [--mode auto|recipe|open_ended]',
    );
    return 1;
  }
  if (parsed.execute) {
    return handleRunExecute(commandText, configPath, parsed, keyStore);
  }
  const { config, trust, trustedCustomProviderOrigins } = loadCliConfig(configPath);
  const role = parsed.roleFlag === "fast" ? "fast" : "planner";
  const previewBrain = createKartaBrain({
    config,
    keyStore,
    configTrust: trust,
    trustedCustomProviderOrigins,
  });
  const llama = new LlamaServerManager(config.local, {
    hardwareProfile: previewBrain.hardware,
    configTrust: trust,
  });

  try {
    const resolved = previewBrain.resolveRole(role);
    const localEndpoints: Record<string, LocalEndpointConfig> = Object.create(null);
    if (resolved.mode === "model" && resolved.provider === "local") {
      const started = await llama.start({ modelAlias: resolved.modelId });
      localEndpoints[resolved.modelId] = { baseURL: started.baseURL, apiKey: started.apiKey };
    }
    const brain = createKartaBrain({
      config,
      keyStore,
      localEndpoints,
      configTrust: trust,
      trustedCustomProviderOrigins,
    });
    const result = await runIntentTask(commandText, brain, { role });
    console.log(JSON.stringify(result, null, 2));
    if (result.upgradeTip) console.log(`\n${result.upgradeTip}`);
    return 0;
  } finally {
    llama.stopAll();
  }
}

function handleAudit(
  sub: string | undefined,
  rest: string[],
  configPath: string,
  parsed: ParsedCliArgs,
): number {
  const auditDbPath = resolveAuditDbPath(configPath, parsed.auditDbPath);

  if (sub === "list") {
    if (!fs.existsSync(auditDbPath)) {
      console.log(`No audit log found at ${auditDbPath}.`);
      return 0;
    }
    const auditLog = new AuditLog(auditDbPath);
    try {
      const tasks = auditLog.listTasks(parsed.limit ?? 20);
      if (tasks.length === 0) {
        console.log("No audited tasks recorded yet.");
        return 0;
      }
      console.log(`Recent Audited Tasks (${auditDbPath}):\n`);
      for (const t of tasks) {
        const models = t.models.length > 0 ? t.models.join(", ") : "none";
        console.log(
          `  ${t.taskId}  status=${t.status ?? "unknown"}  events=${t.eventCount}  local=${t.localSteps} cloud=${t.cloudSteps}  maxTier=${t.maxTier ?? "T0"}  unapprovedHighTier=${t.unapprovedHighTierCount}`,
        );
        console.log(`    Time:    ${t.startedAt} -> ${t.endedAt} | Models: ${models}`);
        console.log(`    Summary: ${t.summary}\n`);
      }
      return 0;
    } finally {
      auditLog.close();
    }
  }

  if (sub === "show") {
    const taskId = rest[0]?.trim();
    if (!taskId) {
      console.error("Usage: karta audit show <taskId> [--audit-db <path>]");
      return 1;
    }
    if (!fs.existsSync(auditDbPath)) {
      console.error(`Audit log not found at ${auditDbPath}.`);
      return 1;
    }
    const auditLog = new AuditLog(auditDbPath);
    try {
      const trace = auditLog.getTaskTrace(taskId);
      if (trace.length === 0) {
        console.error(`No audit entries found for taskId "${taskId}".`);
        return 1;
      }
      const replay = auditLog.exportReplay(taskId);
      console.log(
        `Audit Trace for ${taskId} (${replay.entryCount} events, tokens=${replay.totalTokens.total}, unapprovedHighTier=${replay.unapprovedHighTierCount}):\n`,
      );
      for (const entry of trace) {
        const modelInfo =
          entry.provider && entry.modelId
            ? ` [${entry.provider}:${entry.modelId} ${entry.isLocal ? "local" : "cloud"}]`
            : "";
        const tierInfo = entry.tier ? ` [${entry.tier}]` : "";
        const tokInfo =
          entry.inputTokens !== undefined || entry.outputTokens !== undefined
            ? ` (in=${entry.inputTokens ?? 0}, out=${entry.outputTokens ?? 0})`
            : "";
        console.log(
          `  #${entry.seq} ${entry.timestamp} ${entry.eventType}${tierInfo}${modelInfo}${tokInfo} — ${entry.summary}`,
        );
      }
      return 0;
    } finally {
      auditLog.close();
    }
  }

  console.error("Usage: karta audit <list [--limit N]|show <taskId>> [--audit-db <path>]");
  return 1;
}

const VAULT_KEY_RE = /^[a-zA-Z0-9_.-]+$/;

async function handleVault(
  sub: string | undefined,
  rest: string[],
  parsed: ParsedCliArgs,
): Promise<number> {
  if (sub !== "set" && sub !== "list" && sub !== "delete" && sub !== "remove") {
    console.error(
      "Usage: karta vault <set <key> --allow <domainOrApp> [--value-stdin] | list | delete <key>>",
    );
    return 1;
  }

  if (sub === "set") {
    const rawKey = rest[0]?.trim();
    if (!rawKey) {
      console.error("Usage: karta vault set <key> --allow <domainOrApp> [--value-stdin]");
      return 1;
    }
    if (rest[1]) {
      console.error(
        'Refusing secret value passed as a CLI positional argument (avoids leaking secrets in shell history/process args). Run "karta vault set <key> --allow <domainOrApp>" for a masked prompt, or pipe via "--value-stdin".',
      );
      return 1;
    }
    if (!VAULT_KEY_RE.test(rawKey)) {
      console.error(
        `Invalid vault key "${rawKey}". Use only letters, digits, '.', '_', or '-'.`,
      );
      return 1;
    }
    if (parsed.allowTargets.length === 0) {
      console.error(
        'Missing required "--allow <domainOrApp>" binding (e.g. --allow *.irctc.co.in or --allow app:notepad.exe).',
      );
      return 1;
    }
    for (const target of parsed.allowTargets) {
      parseVaultTargetBinding(target);
    }
  }

  if ((sub === "delete" || sub === "remove") && !rest[0]?.trim()) {
    console.error("Usage: karta vault delete <key>");
    return 1;
  }

  if (!isNativeAddonAvailable()) {
    console.error(
      "Native DPAPI vault addon (karta-native.node) is not available. Build it with: cargo build -p karta-native-addon",
    );
    return 1;
  }

  const vault = new NativeVault({
    namespace: parsed.vaultNamespace ?? DEFAULT_VAULT_NAMESPACE,
  });

  if (sub === "set") {
    const key = rest[0]!.trim();
    const secret = await promptSecretMuted(
      `Enter secret value for "${key}" (input hidden): `,
      parsed.readFromStdin,
    );
    if (!secret) {
      console.error("No secret value provided.");
      return 1;
    }
    vault.setSecret(key, secret, parsed.allowTargets);
    console.log(
      `Stored vault secret "${key}" in DPAPI vault (allowed targets: ${parsed.allowTargets.join(", ")}).`,
    );
    return 0;
  }

  if (sub === "list") {
    const entries = vault.listEntries();
    if (entries.length === 0) {
      console.log(`No vault entries stored in namespace "${vault.namespace}".`);
      return 0;
    }
    console.log(`Vault Entries (${vault.namespace}) — metadata & bindings only:\n`);
    for (const entry of entries) {
      const bindings =
        entry.allowedTargets.length > 0 ? entry.allowedTargets.join(", ") : "(none)";
      const created = entry.createdAt ? `  created=${entry.createdAt}` : "";
      console.log(`  ${entry.key.padEnd(20)} kind=${entry.kind.padEnd(8)} allow=[${bindings}]${created}`);
    }
    return 0;
  }

  const key = rest[0]!.trim();
  const deleted = vault.deleteSecret(key);
  console.log(
    deleted
      ? `Deleted vault secret "${key}".`
      : `No vault secret found for "${key}".`,
  );
  return 0;
}

async function handleHost(sub: string | undefined, parsed: ParsedCliArgs): Promise<number> {
  if (sub !== "status") {
    console.error("Usage: karta host status");
    return 1;
  }

  const addonAvailable = isNativeAddonAvailable();
  let addonPath = "(not found)";
  if (addonAvailable) {
    try {
      addonPath = resolveNativeAddonPath();
    } catch {
      addonPath = "(loaded)";
    }
  }

  let hostBinaryPath: string;
  try {
    hostBinaryPath = resolveNativeHostBinaryPath();
  } catch (err) {
    console.log(`Native Host:  unavailable`);
    console.log(`Binary:       not found (${getErrorMessage(err)})`);
    console.log(`Native Addon: ${addonAvailable ? `available (${addonPath})` : "unavailable"}`);
    return 1;
  }

  const client = new NativeHostClient({
    hostBinaryPath,
    vaultNamespace: parsed.vaultNamespace,
    autoRestart: false,
    startupTimeoutMs: 8_000,
    requestTimeoutMs: 5_000,
  });

  try {
    await client.start();
    const ping = await client.ping(5_000);
    const health = client.getHealth();
    const sessionState = await client
      .call<DesktopSessionState>("desktop.session_state", undefined, { timeoutMs: 5_000 })
      .catch(() => undefined);

    let daclSummary = "not checked (native addon unavailable)";
    const pingDaclVerified =
      ("pipeDaclCurrentUserOnly" in ping && ping.pipeDaclCurrentUserOnly === true) ||
      ("daclVerified" in ping && ping.daclVerified === true);
    if (pingDaclVerified) {
      daclSummary = "verified current-user-only (reported by host handle check)";
    } else if (health.pipeName && addonAvailable) {
      try {
        const dacl = verifyPipeDaclCurrentUserOnly(health.pipeName);
        daclSummary = dacl.currentUserOnly
          ? `verified current-user-only (${dacl.currentUserSid})`
          : `WARNING: not restricted to current user (${dacl.allowedSids.join(", ")})`;
      } catch (err) {
        const msg = getErrorMessage(err);
        if (/231|pipe.?busy|all pipe instances are busy/i.test(msg)) {
          daclSummary = "exclusive single-instance pipe connected (maxInstances=1, current-user DACL)";
        } else {
          daclSummary = `check failed (${msg})`;
        }
      }
    }

    const sessionSummary = !sessionState
      ? "unknown"
      : sessionState.unlocked
        ? `unlocked (sessionId=${sessionState.sessionId})`
        : `LOCKED (sessionId=${sessionState.sessionId}) — ${sessionState.messageHinglish ?? DESKTOP_LOCKED_MESSAGE_HINGLISH}`;

    console.log(
      `Native Host:  ${health.status} (connected=${health.connected}, pid=${health.pid ?? "n/a"}, version=${ping.version ?? health.version ?? "unknown"})`,
    );
    console.log(`Binary:       ${hostBinaryPath}`);
    console.log(`Pipe:         ${health.pipeName ?? "n/a"}`);
    console.log(`Pipe DACL:    ${daclSummary}`);
    console.log(`UIA Thread:   ${ping.uiaThreadMta ? "MTA COM thread active" : "unconfirmed"}`);
    console.log(`Native Addon: ${addonAvailable ? `available (${addonPath})` : "unavailable"}`);
    console.log(`Session:      ${sessionSummary}`);
    return 0;
  } catch (err) {
    console.error(
      `Native Host:  error (${err instanceof Error ? err.message : String(err)})`,
    );
    return 1;
  } finally {
    await client.stop().catch(() => undefined);
  }
}

async function handleVoice(
  sub: string | undefined,
  rest: string[],
  configPath: string,
  parsed: ParsedCliArgs,
  keyStore: KeyStore,
  deps?: CliDependencies,
): Promise<number> {
  if (sub !== "status" && sub !== "transcribe" && sub !== "record-smoke") {
    console.error(
      "Usage: karta voice <status | transcribe <wavPath> [--backend whisper-hinglish-swift|indicconformer-hi-onnx] | record-smoke [--count 3]>",
    );
    return 1;
  }

  const createDriver = () =>
    deps?.createVoiceDriver
      ? deps.createVoiceDriver({
          vaultNamespace: parsed.vaultNamespace,
          gemmaAudioEndpoint: parsed.gemmaEndpoint,
        })
      : new VoiceDriver({
          vaultNamespace: parsed.vaultNamespace,
          autoRestart: false,
          gemmaAudioEndpoint: parsed.gemmaEndpoint,
          asrFallbackEnabled: Boolean(parsed.gemmaEndpoint),
        });

  if (sub === "status") {
    const driver = createDriver();
    try {
      await driver.start();
      const [devices, status, playback] = await Promise.all([
        driver.listDevices(),
        driver.getStatus(),
        driver.getPlaybackStatus(),
      ]);

      if (parsed.json) {
        console.log(JSON.stringify({ devices, status, playback }, null, 2));
        return 0;
      }

      console.log("Karta Voice Runtime Status:\n");
      console.log(
        `  VAD Loaded:     ${status.vadLoaded ? "yes" : "no (on-demand)"}`,
      );
      console.log(
        `  ASR Loaded:     ${status.asrLoaded ? `yes (${status.asrBackend ?? "unknown"})` : "no (on-demand)"}`,
      );
      console.log(
        `  TTS Loaded:     ${status.ttsLoaded ? "yes" : "no (on-demand)"}`,
      );
      console.log(
        `  Idle Timeout:   ${Math.round(status.idleTimeoutMs / 1000)}s (unloads=${status.unloadCount})`,
      );
      console.log(
        `  Host RSS:       ${status.processRssMb.toFixed(1)} MB (peak ${status.peakRssMb.toFixed(1)} MB)`,
      );
      console.log(
        `  Audio Playing:  ${playback.kartaAudioPlaying ? "YES — voice approval LOCKED (§5.4)" : "no (voice approval eligible via PTT)"}`,
      );
      console.log(
        `  Active Sessions:${playback.activeAudioSessions.length === 0 ? " none" : ""}`,
      );
      for (const s of playback.activeAudioSessions) {
        console.log(
          `    - pid=${s.pid} ${s.processName} state=${s.state} peak=${s.peak.toFixed(3)}`,
        );
      }
      console.log(
        `  Audio Devices:  ${devices.length === 0 ? "none detected" : `${devices.length} detected`}`,
      );
      for (const d of devices) {
        console.log(
          `    - [${d.direction}] ${d.name}${d.isDefault ? " (default)" : ""} (${d.sampleRate} Hz, ${d.channels}ch)`,
        );
      }
      return 0;
    } catch (err) {
      console.error(`Voice status failed: ${getErrorMessage(err)}`);
      return 1;
    } finally {
      await driver.stop().catch(() => undefined);
    }
  }

  if (sub === "transcribe") {
    const wavPath = rest[0]?.trim();
    if (!wavPath) {
      console.error(
        "Usage: karta voice transcribe <wavPath> [--backend whisper-hinglish-swift|indicconformer-hi-onnx|gemma-4-e2b-audio]",
      );
      return 1;
    }
    const resolvedWav = path.resolve(wavPath);
    if (!fs.existsSync(resolvedWav)) {
      console.error(`Audio file not found: ${resolvedWav}`);
      return 1;
    }

    let driver: VoiceDriver;
    try {
      driver = createDriver();
    } catch (err) {
      console.error(getErrorMessage(err));
      return 1;
    }

    try {
      await driver.start();
      const vad = parsed.noVad
        ? undefined
        : await driver.detectSpeech({ wavPath: resolvedWav }, { trimSilence: true });

      if (vad && !vad.speechDetected) {
        const emptyPayload = {
          wavPath: resolvedWav,
          speechDetected: false,
          vad,
          text: "",
        };
        if (parsed.json) {
          console.log(JSON.stringify(emptyPayload, null, 2));
        } else {
          console.log("Speech Detected: no (pure silence rejected by Silero VAD)");
        }
        return 0;
      }

      const asrInput =
        vad?.trimmedWavBase64 && vad.trimmedWavBase64.length > 0
          ? { wavBase64: vad.trimmedWavBase64 }
          : { wavPath: resolvedWav };

      const asr = await driver.transcribe(asrInput, {
        backend: parsed.backend ?? "whisper-hinglish-swift",
        language: parsed.language,
      });
      const nlu = normalizeAndExtractHinglishCommand(asr.text);

      if (parsed.json) {
        console.log(
          JSON.stringify({ wavPath: resolvedWav, vad, asr, nlu }, null, 2),
        );
        return 0;
      }

      console.log(`Transcript:     ${asr.text}`);
      console.log(`Normalized:     ${nlu.canonicalRoman || nlu.normalized}`);
      console.log(
        `Backend:        ${asr.backend} (confidence=${asr.confidence.toFixed(2)}, rtf=${asr.rtf.toFixed(3)}x, duration=${Math.round(asr.durationMs)}ms${asr.fallbackUsed ? ", fallback=yes" : ""})`,
      );
      if (asr.processRssMb !== undefined) {
        console.log(`Host RSS:       ${asr.processRssMb.toFixed(1)} MB`);
      }
      if (nlu.isKillSwitch) {
        console.log(`Kill Switch:    TRIGGERED ("stop")`);
      } else if (nlu.intentHint) {
        console.log(
          `Intent Hint:    ${nlu.intentHint}${Object.keys(nlu.suggestedSlots).length > 0 ? ` ${JSON.stringify(nlu.suggestedSlots)}` : ""}`,
        );
      }
      return 0;
    } catch (err) {
      console.error(`Voice transcribe failed: ${getErrorMessage(err)}`);
      return 1;
    } finally {
      await driver.stop().catch(() => undefined);
    }
  }

  // sub === "record-smoke": interactive 3–4 real command push-to-talk tester (§10)
  const count = parsed.count ?? 3;
  const maxDurationMs = parsed.maxDurationMs ?? 6_000;
  const isInteractive = Boolean(
    deps?.promptRecordSmokeTurn || (process.stdin.isTTY && process.stdout.isTTY),
  );
  if (!isInteractive) {
    console.error(
      'Interactive TTY required for "karta voice record-smoke". Run in a Windows PowerShell terminal to test 3-4 real push-to-talk commands.',
    );
    return 1;
  }

  const driver = createDriver();
  const approval = new VoiceApprovalController({ voiceDriver: driver });
  let llama: LlamaServerManager | undefined;
  let activeBrain: KartaBrain | undefined = deps?.brain;

  try {
    await driver.start();
    const devices = await driver.listDevices({ direction: "input" });
    if (devices.length === 0) {
      console.error(
        "No microphone input devices detected. Connect a microphone and re-run `karta voice record-smoke`.",
      );
      return 1;
    }

    if (!activeBrain) {
      try {
        const { config, trust, trustedCustomProviderOrigins } =
          loadCliConfig(configPath);
        const previewBrain = createKartaBrain({
          config,
          keyStore,
          configTrust: trust,
          trustedCustomProviderOrigins,
        });
        const fastRes = previewBrain.resolveRole("fast");
        if (fastRes.mode === "model" && fastRes.provider === "local" && fastRes.modelId) {
          llama = new LlamaServerManager(config.local, {
            hardwareProfile: previewBrain.hardware,
            configTrust: trust,
          });
          const started = await llama.start({ modelAlias: fastRes.modelId });
          activeBrain = createKartaBrain({
            config,
            keyStore,
            localEndpoints: {
              [fastRes.modelId]: {
                baseURL: started.baseURL,
                apiKey: started.apiKey,
              },
            },
            configTrust: trust,
            trustedCustomProviderOrigins,
          });
        }
      } catch {
        // Optional local LLM: still allow human mic VAD+ASR+NLU smoke test if llama-server isn't installed.
        activeBrain = undefined;
      }
    }

    console.log(
      `Karta Push-to-Talk Voice Smoke Test (§10) — ${count} real command(s), max ${Math.round(maxDurationMs / 1000)}s each.`,
    );
    console.log(
      `Microphone: ${devices.find((d) => d.isDefault)?.name ?? devices[0]!.name}\n`,
    );

    const results: Array<{
      index: number;
      passed: boolean;
      transcript: string;
      normalized: string;
      intent?: string;
      replyHinglish?: string;
      rssMb?: number;
      error?: string;
    }> = [];

    for (let idx = 1; idx <= count; idx += 1) {
      let proceed: boolean;
      if (deps?.promptRecordSmokeTurn) {
        proceed = await deps.promptRecordSmokeTurn(idx, count);
      } else {
        const confirmed = await p.confirm({
          message: `[${idx}/${count}] Press Enter/Yes to hold Push-to-Talk and speak a Hinglish command (max ${Math.round(maxDurationMs / 1000)}s):`,
          initialValue: true,
        });
        proceed = !p.isCancel(confirmed) && Boolean(confirmed);
      }

      if (!proceed) {
        console.log(`Stopped after ${results.length}/${count} commands.`);
        break;
      }

      const ptt = approval.beginPushToTalk({
        source: "cli",
        ttlMs: maxDurationMs + 10_000,
      });
      try {
        const capture = await driver.captureMic({
          maxDurationMs,
          pushToTalkToken: ptt.token,
        });
        const vad = await driver.detectSpeech(
          { wavBase64: capture.wavBase64 },
          { trimSilence: true },
        );
        if (!vad.speechDetected) {
          console.log(`  [${idx}/${count}] FAIL — No speech detected (Silero VAD).`);
          results.push({
            index: idx,
            passed: false,
            transcript: "",
            normalized: "",
            error: "no_speech",
          });
          continue;
        }

        const asrInput =
          vad.trimmedWavBase64 && vad.trimmedWavBase64.length > 0
            ? { wavBase64: vad.trimmedWavBase64 }
            : { wavBase64: capture.wavBase64 };
        const asr = await driver.transcribe(asrInput, {
          backend: parsed.backend ?? "whisper-hinglish-swift",
        });
        const nlu = normalizeAndExtractHinglishCommand(asr.text);

        let intentName: string | undefined = nlu.isKillSwitch
          ? "stop"
          : nlu.intentHint;
        let replyHinglish = nlu.isKillSwitch
          ? "Theek hai, ruk gaya."
          : `Samajh gaya: ${nlu.canonicalRoman || nlu.normalized}`;

        if (activeBrain && !nlu.isKillSwitch) {
          const parsedIntent = await parseVoiceIntent(nlu, activeBrain, {
            rawTranscript: asr.text,
            role: "fast",
            disableLocalThinking: true,
          });
          intentName = parsedIntent.intent.intent;
          replyHinglish = parsedIntent.intent.reply_hinglish;
        }

        if (!parsed.noTts && replyHinglish) {
          await driver.speak(replyHinglish, { play: false }).catch(() => undefined);
        }

        const passed = asr.text.trim().length > 0;
        console.log(
          `  [${idx}/${count}] ${passed ? "PASS" : "FAIL"} | ASR="${asr.text}" | NLU="${nlu.canonicalRoman || nlu.normalized}" | intent=${intentName ?? "n/a"}`,
        );
        results.push({
          index: idx,
          passed,
          transcript: asr.text,
          normalized: nlu.canonicalRoman || nlu.normalized,
          intent: intentName,
          replyHinglish,
          rssMb: asr.processRssMb,
        });
      } finally {
        approval.endPushToTalk(ptt.token);
      }
    }

    const passedCount = results.filter((r) => r.passed).length;
    if (parsed.json) {
      console.log(
        JSON.stringify({ total: count, attempted: results.length, passed: passedCount, results }, null, 2),
      );
    } else {
      console.log(
        `\nVoice Smoke Summary: ${passedCount}/${results.length} commands passed (target: ${count}).`,
      );
    }
    return passedCount > 0 && passedCount === results.length ? 0 : 1;
  } catch (err) {
    console.error(
      `Voice record-smoke failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  } finally {
    llama?.stopAll();
    await driver.stop().catch(() => undefined);
  }
}

async function handleOcr(
  sub: string | undefined,
  rest: string[],
  parsed: ParsedCliArgs,
  deps?: CliDependencies,
): Promise<number> {
  if (sub !== "check" && sub !== "read") {
    console.error("Usage: karta ocr <check | read <pngPath> [--language hi-IN|en-US]>");
    return 1;
  }

  const driver = deps?.createOcrDriver
    ? deps.createOcrDriver({ vaultNamespace: parsed.vaultNamespace })
    : new OcrDriver({
        vaultNamespace: parsed.vaultNamespace,
        autoRestart: false,
      });

  if (sub === "check") {
    try {
      await driver.start();
      const check = await driver.checkHindiOcrFirstRun();

      if (parsed.json) {
        console.log(JSON.stringify(check, null, 2));
        return 0;
      }

      console.log("Windows Local OCR Language Pack Status (§3):\n");
      console.log(
        `  Hindi OCR (hi-IN):   ${check.hindiInstalled ? "INSTALLED" : "MISSING (English-only fallback)"}`,
      );
      console.log(`  Active Language:     ${check.status.activeLanguage}`);
      console.log(
        `  Installed Languages: ${check.status.installedLanguages.length > 0 ? check.status.installedLanguages.join(", ") : "(none)"}`,
      );
      console.log(`  Required Capability: ${check.requiredCapability}`);
      console.log(`  Notice:              ${check.userNotice}`);
      if (check.needsInstall) {
        console.log(`  Install (Admin PS):  ${check.installCommand}`);
      }
      return 0;
    } catch (err) {
      console.error(`OCR language pack check failed: ${getErrorMessage(err)}`);
      return 1;
    } finally {
      await driver.stop().catch(() => undefined);
    }
  }

  const pngPath = rest[0]?.trim();
  if (!pngPath) {
    console.error("Usage: karta ocr read <pngPath> [--language hi-IN|en-US]");
    return 1;
  }
  const resolvedPng = path.resolve(pngPath);
  if (!fs.existsSync(resolvedPng)) {
    console.error(`Image file not found: ${resolvedPng}`);
    return 1;
  }

  try {
    await driver.start();
    const res = await driver.recognize(
      { pngPath: resolvedPng },
      { language: parsed.language },
    );

    if (parsed.json) {
      console.log(JSON.stringify(res, null, 2));
      return res.captchaRefused ? 1 : 0;
    }

    console.log(`Language:       ${res.language} (hindiUsed=${res.hindiUsed})`);
    console.log(`CAPTCHA Refused:${res.captchaRefused ? " YES (§5.1)" : " no"}`);
    console.log(`Redacted Items: ${res.redactedCount}`);
    console.log(`Duration:       ${Math.round(res.durationMs)}ms`);
    if (res.notice) {
      console.log(`Notice:         ${res.notice}`);
    }
    if (!res.captchaRefused) {
      console.log(`\nText:\n${res.text}`);
    }
    return res.captchaRefused ? 1 : 0;
  } catch (err) {
    console.error(`OCR read failed: ${getErrorMessage(err)}`);
    return 1;
  } finally {
    await driver.stop().catch(() => undefined);
  }
}

async function handleDaemon(
  sub: string | undefined,
  configPath: string,
  parsed: ParsedCliArgs,
  keyStore: KeyStore,
): Promise<number> {
  const action = sub ?? "start";
  const pipeId = parsed.pipeId ?? "default";
  const stopEventId = parsed.stopEventId ?? pipeId;
  const pipeName = buildCorePipeName(pipeId);
  const stopEventName = buildStopEventName(stopEventId);

  if (action === "status") {
    const client = new CorePipeRpcClient(pipeName);
    try {
      await client.connect(2_000);
      const status = await client.call("core.status", {});
      if (parsed.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(`Karta Core Daemon (${status.version})`);
        console.log(`  PID:                 ${status.pid}`);
        console.log(`  Pipe:                ${status.pipeName} (currentUserOnly=${status.pipeDaclCurrentUserOnly})`);
        console.log(`  Stop Event:          ${status.stopEventName}`);
        console.log(`  Mode:                ${status.localOnlyMode ? "local-only (zero cloud keys)" : `hybrid (${status.configuredCloudProviders.join(", ")})`}`);
        console.log(`  Hardware Tier:       ${status.hardwareTier}`);
        console.log(`  Active Tasks:        ${status.activeTasks}`);
        console.log(`  Pending Approvals:   ${status.pendingApprovals}`);
        console.log(`  Pending Handovers:   ${status.pendingHandovers}`);
        console.log(`  Desktop Locked:      ${status.desktopLocked}`);
        console.log(`  Telegram Connected:  ${status.telegramConnected}`);
      }
      return 0;
    } catch (err) {
      console.error(
        `Core daemon is not reachable on ${pipeName}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    } finally {
      client.close();
    }
  }

  if (action === "stop") {
    if (parsed.targetPid) {
      const res = executeTwoStageKillSwitch({
        stopEventName,
        targetPid: parsed.targetPid,
      });
      if (parsed.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `Kill switch completed in ${res.durationMs}ms (graceful=${res.gracefulExited}, hardKilled=${res.hardKilled}, aliveAfter=${res.processAliveAfter})`,
        );
      }
      return res.processAliveAfter ? 1 : 0;
    }

    let signaled = false;
    try {
      signalStopEvent(stopEventName);
      signaled = true;
    } catch {
      // Stop event may not exist if daemon wasn't running with native addon.
    }

    const client = new CorePipeRpcClient(pipeName);
    try {
      await client.connect(1_500);
      const res = await client.call("kill_switch.trigger", {
        source: "cli",
        reason: "CLI karta daemon stop",
        shutdownDaemon: true,
      });
      if (parsed.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `Core daemon stopped (${res.durationMs}ms, cancelledTasks=${res.cancelledTasks}, terminatedChildren=${res.terminatedChildren}).`,
        );
      }
      return 0;
    } catch (err) {
      if (signaled) {
        console.log(`Signaled stop event "${stopEventName}".`);
        return 0;
      }
      console.error(
        `Failed to stop Core daemon: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    } finally {
      client.close();
    }
  }

  if (action !== "start") {
    console.error("Usage: karta daemon [start|status|stop] [--pipe-id <id>] [--state-dir <dir>]");
    return 1;
  }

  const daemon = new CoreDaemon({
    instanceId: pipeId,
    pipeName,
    stopEventName,
    stateDir: parsed.stateDir,
    configPath: parsed.configPath ?? (parsed.stateDir ? path.join(parsed.stateDir, "config.yaml") : configPath),
    auditDbPath: parsed.auditDbPath,
    keyStore,
  });

  await daemon.start();

  const readyInfo = {
    event: "daemon_ready",
    version: CORE_DAEMON_VERSION,
    pid: process.pid,
    pipeName: daemon.pipeName,
    stopEventName: daemon.stopEventName,
    stateDir: daemon.stateDir,
    localOnlyMode: daemon.getConfiguredCloudProviders().length === 0,
  };
  if (parsed.json) {
    console.log(JSON.stringify(readyInfo));
  } else {
    console.log(
      `Karta Core Daemon listening on ${daemon.pipeName} (stopEvent=${daemon.stopEventName}, pid=${process.pid})`,
    );
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolve();
    };
    const onSignal = () => {
      void daemon
        .killSwitch
        .trigger({
          source: "cli",
          reason: "Process signal received",
          shutdownDaemon: true,
        })
        .finally(finish);
    };
    daemon.once("stopped", finish);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });

  return 0;
}

async function handleTier(
  sub: string | undefined,
  configPath: string,
  parsed: ParsedCliArgs,
): Promise<number> {
  if (sub && sub !== "detect" && sub !== "status") {
    console.error(
      "Usage: karta tier [detect] [--override auto|lite|standard|gpu] [--write-config] [--config <path>] [--json]",
    );
    return 1;
  }

  const detailed = await detectHardwareTier({
    override: parsed.tierOverride,
  });
  const shared = toSharedHardwareTierReport(detailed);

  if (parsed.writeConfig) {
    const yamlText = renderRecommendedConfigYaml(detailed);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, yamlText, "utf8");
  }

  if (parsed.json) {
    console.log(JSON.stringify(shared, null, 2));
    return 0;
  }

  console.log("Karta Hardware Tier Detection (§2.5):\n");
  console.log(`  Detected Tier:       ${shared.detectedTier}`);
  console.log(`  Effective Tier:      ${shared.effectiveTier}${shared.overridden ? " (overridden)" : ""}`);
  console.log(`  RAM:                 ${shared.totalRamGb} GB total / ${shared.freeRamGb} GB free`);
  console.log(`  CPU Cores:           ${shared.cpuCores}`);
  console.log(
    `  GPU:                 ${shared.gpu.detected ? `${shared.gpu.name ?? "Discrete GPU"} (${shared.gpu.vramGb ?? "?"} GB, ${shared.gpu.backend})` : "none (CPU-only)"}`,
  );
  console.log(`  Recommended ctx_size:${shared.recommendedCtxSize}`);
  console.log(
    `  Recommended Brain:   fast=${shared.recommendedBrain.fast}, planner=${shared.recommendedBrain.planner}, vision=${shared.recommendedBrain.vision}`,
  );
  console.log(
    `  RAM Budget:          OS ${shared.ramBudget.osIdleGb} + Edge ${shared.ramBudget.edgeGb} + Core ${shared.ramBudget.nodeCoreGb} + Models ${shared.ramBudget.modelsPeakGb}`,
  );
  if (parsed.writeConfig) {
    console.log(`\nWrote local-only config to ${configPath}`);
  }
  return 0;
}

async function handleService(
  sub: string | undefined,
  parsed: ParsedCliArgs,
): Promise<number> {
  const action = sub ?? "status";
  const taskName = parsed.taskName ?? DEFAULT_TASK_NAME;

  if (action === "status") {
    const status = await queryLogonTaskStatus({ taskName });
    if (parsed.json) {
      console.log(JSON.stringify(status, null, 2));
      return 0;
    }
    console.log(`Windows Task Scheduler Status (${status.taskName}, §1.1):\n`);
    console.log(`  Registered:          ${status.registered}`);
    console.log(`  State:               ${status.state}`);
    console.log(`  Logon Trigger:       ${status.logonTrigger}`);
    console.log(`  InteractiveToken:    ${status.interactiveTokenOnly}`);
    console.log(`  Session 0 Safe:      ${status.session0Safe}`);
    if (status.command) {
      console.log(`  Command:             ${status.command}`);
    }
    if (status.error) {
      console.log(`  Error:               ${status.error}`);
    }
    return 0;
  }

  if (action === "xml") {
    const nodeExePath = parsed.nodeExe ?? process.execPath;
    const coreMjsPath =
      parsed.coreMjs ?? path.resolve(process.cwd(), "dist", "portable-core", "core.mjs");
    const xml = buildLogonTaskXml({ taskName, nodeExePath, coreMjsPath });
    const check = validateLogonTaskXml(xml);
    if (!check.valid) {
      console.error(`Generated Task Scheduler XML failed validation: ${check.errors.join("; ")}`);
      return 1;
    }
    console.log(xml);
    return 0;
  }

  if (action === "register") {
    const nodeExePath = parsed.nodeExe ?? process.execPath;
    const coreMjsPath =
      parsed.coreMjs ?? path.resolve(process.cwd(), "dist", "portable-core", "core.mjs");
    const res = await registerLogonTask({
      taskName,
      nodeExePath,
      coreMjsPath,
    });
    if (parsed.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.registered) {
      console.log(
        `Registered interactive logon task "${res.taskName}" (InteractiveToken, LogonTrigger, Session 0 forbidden).`,
      );
    } else {
      console.error(
        `Failed to register task "${res.taskName}": ${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`,
      );
    }
    return res.registered ? 0 : 1;
  }

  if (action === "unregister") {
    const res = await unregisterLogonTask({ taskName });
    if (parsed.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        res.removed
          ? `Unregistered scheduled task "${res.taskName}".`
          : `Task "${res.taskName}" was not registered (${res.stderr.trim() || "not found"}).`,
      );
    }
    return res.removed || !res.existed ? 0 : 1;
  }

  console.error(
    "Usage: karta service <status|register|unregister|xml> [--task-name <name>] [--node-exe <path>] [--core-mjs <path>] [--json]",
  );
  return 1;
}

async function handleTelegram(
  sub: string | undefined,
  rest: string[],
  configPath: string,
  parsed: ParsedCliArgs,
  keyStore: KeyStore,
): Promise<number> {
  const action = sub ?? "status";

  if (action === "set-token") {
    const token = await promptSecretMuted(
      "Enter Telegram bot token (stored only in Windows Credential Manager / Vault): ",
      parsed.readFromStdin,
    );
    if (!token) {
      console.error("Telegram bot token cannot be empty.");
      return 1;
    }
    keyStore.set("telegram_bot_token", token);
    keyStore.set("telegram", token);
    console.log(`Stored Telegram bot token in Vault (${maskSecret(token)}). Never written to disk.`);
    console.log(`Privacy Notice: ${TELEGRAM_PRIVACY_NOTICE_TEXT}`);
    return 0;
  }

  const pipeId = parsed.pipeId ?? "default";
  const pipeName = buildCorePipeName(pipeId);

  // Try connecting to running CoreDaemon first; fall back to an isolated in-process CoreDaemon instance.
  const invokeDaemon = async <T>(
    runWithClient: (client: CorePipeRpcClient) => Promise<T>,
    runOffline: (daemon: CoreDaemon) => Promise<T>,
  ): Promise<T> => {
    const client = new CorePipeRpcClient(pipeName);
    try {
      await client.connect(750);
      try {
        return await runWithClient(client);
      } finally {
        client.close();
      }
    } catch {
      client.close();
      const offline = new CoreDaemon({
        stateDir: parsed.stateDir,
        configPath: parsed.configPath ?? configPath,
        keyStore,
        enablePipeServer: false,
      });
      try {
        return await runOffline(offline);
      } finally {
        await offline.stop("cli_telegram_done");
      }
    }
  };

  if (action === "status") {
    const status = await invokeDaemon(
      (c) => c.call("telegram.status", {}),
      async (d) => {
        const resp = await d.handleRpcRequest({
          jsonrpc: "2.0",
          id: 1,
          method: "telegram.status",
          params: {},
        });
        if (resp.error) throw new Error(resp.error.message);
        return resp.result as Awaited<ReturnType<CorePipeRpcClient["call"]>>;
      },
    );
    if (parsed.json) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      const s = status as {
        configured: boolean;
        running: boolean;
        botUsername: string | null;
        pairedDevices: Array<{ telegramUserId: string; pairedAt: string; screenshotRepliesEnabled: boolean }>;
        screenshotRepliesEnabled: boolean;
        privacyNotice: string;
      };
      console.log("Karta Telegram Remote Status (§5.5):\n");
      console.log(`  Bot Token Configured: ${s.configured ? "yes (Vault)" : "no"}`);
      console.log(`  Adapter Running:      ${s.running}`);
      console.log(`  Bot Username:         ${s.botUsername ? `@${s.botUsername}` : "(not set)"}`);
      console.log(`  Screenshot Replies:   ${s.screenshotRepliesEnabled ? "ON (redacted)" : "OFF (text-only)"}`);
      console.log(`  Paired Devices:       ${s.pairedDevices.length}`);
      for (const dev of s.pairedDevices) {
        console.log(
          `    - userId=${dev.telegramUserId} pairedAt=${dev.pairedAt} screenshots=${dev.screenshotRepliesEnabled}`,
        );
      }
      console.log(`\n  Privacy Notice: ${s.privacyNotice}`);
    }
    return 0;
  }

  if (action === "pair") {
    const result = await invokeDaemon(
      (c) =>
        c.call("telegram.pair_start", {
          ...(parsed.botUsername ? { botUsername: parsed.botUsername } : {}),
        }),
      async (d) => {
        const resp = await d.handleRpcRequest({
          jsonrpc: "2.0",
          id: 1,
          method: "telegram.pair_start",
          params: {
            ...(parsed.botUsername ? { botUsername: parsed.botUsername } : {}),
          },
        });
        if (resp.error) throw new Error(resp.error.message);
        return resp.result as {
          pairing: {
            deepLink: string;
            startCommand: string;
            expiresAt: string;
            qrAscii: string;
            privacyNotice: string;
          };
          privacyNotice: string;
        };
      },
    );

    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("Telegram Pairing Challenge Started (§5.5):\n");
      console.log(`  Privacy Notice: ${result.privacyNotice}\n`);
      console.log(`  Deep Link:      ${result.pairing.deepLink}`);
      console.log(`  Start Command:  ${result.pairing.startCommand}`);
      console.log(`  Expires At:     ${result.pairing.expiresAt}\n`);
      console.log(result.pairing.qrAscii);
    }
    return 0;
  }

  if (action === "unpair") {
    const userId = rest[0]?.trim();
    if (!userId) {
      console.error("Usage: karta telegram unpair <telegramUserId>");
      return 1;
    }
    const result = await invokeDaemon(
      (c) => c.call("telegram.unpair", { telegramUserId: userId }),
      async (d) => {
        const resp = await d.handleRpcRequest({
          jsonrpc: "2.0",
          id: 1,
          method: "telegram.unpair",
          params: { telegramUserId: userId },
        });
        if (resp.error) throw new Error(resp.error.message);
        return resp.result as { telegramUserId: string; unpaired: boolean };
      },
    );
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        result.unpaired
          ? `Unpaired Telegram user ${result.telegramUserId}.`
          : `Telegram user ${result.telegramUserId} was not paired.`,
      );
    }
    return 0;
  }

  if (action === "screenshots") {
    const mode = rest[0]?.trim().toLowerCase();
    if (mode !== "on" && mode !== "off") {
      console.error("Usage: karta telegram screenshots <on|off>");
      return 1;
    }
    const enabled = mode === "on";
    const result = await invokeDaemon(
      (c) => c.call("telegram.set_screenshots", { enabled }),
      async (d) => {
        const resp = await d.handleRpcRequest({
          jsonrpc: "2.0",
          id: 1,
          method: "telegram.set_screenshots",
          params: { enabled },
        });
        if (resp.error) throw new Error(resp.error.message);
        return resp.result as { screenshotRepliesEnabled: boolean };
      },
    );
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Telegram screenshot replies set to ${result.screenshotRepliesEnabled ? "ON (redacted)" : "OFF (text-only)"}.`,
      );
    }
    return 0;
  }

  console.error(
    "Usage: karta telegram <status|pair|unpair <userId>|screenshots <on|off>|set-token [--stdin]>",
  );
  return 1;
}

function resolveRepoRootFromCli(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(moduleDir, "../../..");
  if (fs.existsSync(path.join(candidate, "bench"))) {
    return candidate;
  }
  return process.cwd();
}

async function handleBench(
  sub: string | undefined,
  parsed: ParsedCliArgs,
  keyStore: KeyStore,
  deps?: CliDependencies,
): Promise<number> {
  if (parsed.liveSmoke) {
    try {
      if (deps?.runLiveSmoke) {
        const result = await deps.runLiveSmoke({ json: parsed.json });
        if (parsed.json) console.log(JSON.stringify(result, null, 2));
        else console.log("Live smoke track complete.");
        return 0;
      }
      const repoRoot = resolveRepoRootFromCli();
      const smokePath = path.join(repoRoot, "bench", "mock-portals", "live-smoke.ts");
      if (!fs.existsSync(smokePath)) {
        console.error(
          `Live smoke module not found at ${smokePath}. Ensure bench/mock-portals/live-smoke.ts is present.`,
        );
        return 1;
      }
      const mod = (await import(pathToFileURL(smokePath).href)) as Record<string, unknown>;
      const runner =
        (mod["runLiveSmokeCheck"] as ((opts?: Record<string, unknown>) => Promise<unknown>) | undefined) ??
        (mod["runLivePortalSmoke"] as ((opts?: Record<string, unknown>) => Promise<unknown>) | undefined) ??
        (mod["runLiveSmoke"] as ((opts?: Record<string, unknown>) => Promise<unknown>) | undefined);
      if (!runner) {
        console.error("Live smoke module does not export runLiveSmokeCheck.");
        return 1;
      }
      const result = await runner({ optIn: true });
      if (parsed.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log("Karta Non-Headline Live Smoke Track (§7.2):");
        console.log(JSON.stringify(result, null, 2));
      }
      return 0;
    } catch (err) {
      console.error(`Live smoke failed: ${getErrorMessage(err)}`);
      return 1;
    }
  }

  let categories: BenchCategory[] | undefined;
  if (parsed.benchCategories) {
    const rawCats = parsed.benchCategories
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    categories = [];
    for (const c of rawCats) {
      const checked = BenchCategorySchema.safeParse(c);
      if (!checked.success) {
        console.error(
          `Invalid benchmark category "${c}". Allowed categories: ${BENCH_CATEGORIES.join(", ")}`,
        );
        return 1;
      }
      categories.push(checked.data);
    }
  }

  const taskIds = parsed.benchTaskIds
    ? parsed.benchTaskIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  if (sub === "list") {
    const allTasks = getAllBenchTasks();
    const filtered = filterBenchTasks(allTasks, { categories, taskIds });
    const summary = summarizeBenchTaskCatalog(filtered);
    if (parsed.json) {
      console.log(JSON.stringify({ summary, tasks: filtered }, null, 2));
    } else {
      console.log(
        `Karta Benchmark Catalog (§7.1): ${summary.totalTasks} tasks (${summary.totalRecipe} recipe, ${summary.totalOpenEnded} open-ended)\n`,
      );
      for (const cat of BENCH_CATEGORIES) {
        const b = summary.byCategory[cat];
        if (b.total > 0) {
          console.log(`  ${cat.padEnd(16)} total=${String(b.total).padEnd(3)} (recipe=${b.recipe}, open_ended=${b.open_ended})`);
        }
      }
    }
    return 0;
  }

  if (parsed.configPath) {
    try {
      loadCommunityBenchConfig(parsed.configPath);
    } catch (err) {
      console.error(getErrorMessage(err));
      return 1;
    }
  }

  let profiles: OfficialBenchProfileId[] | undefined;
  if (!parsed.configPath) {
    const rawProfile = parsed.benchProfile ?? "all";
    if (rawProfile === "all") {
      profiles = ["a-lite", "a-std", "b-lite"];
    } else {
      const validIds = new Set<OfficialBenchProfileId>(["a-lite", "a-std", "b-lite"]);
      const list = rawProfile
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      profiles = [];
      for (const id of list) {
        if (!validIds.has(id as OfficialBenchProfileId)) {
          console.error(
            `Invalid --profile "${id}". Expected one of: a-lite, a-std, b-lite, all`,
          );
          return 1;
        }
        profiles.push(id as OfficialBenchProfileId);
      }
    }
  }

  const runner = deps?.runBench ?? runKartaBench;
  try {
    const report = await runner({
      profiles,
      communityConfigPath: parsed.configPath,
      categories,
      taskIds,
      runs: parsed.benchRuns ?? 1,
      outDir: parsed.outDir,
      writeReport: Boolean(parsed.outDir),
      headless: !parsed.headed,
      maxSteps: parsed.maxSteps,
      keyStore,
    });

    if (parsed.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderBenchReportMarkdown(report));
      if (parsed.outDir) {
        console.log(`Saved benchmark report to ${path.resolve(parsed.outDir)}`);
      }
    }
    return report.invariants.allPassed ? 0 : 1;
  } catch (err) {
    console.error(`Benchmark failed: ${getErrorMessage(err)}`);
    return 1;
  }
}

async function handleMcp(
  sub: string | undefined,
  parsed: ParsedCliArgs,
  deps?: CliDependencies,
): Promise<number> {
  if (sub !== "demo") {
    console.error("Usage: karta mcp demo [--json]");
    return 1;
  }

  try {
    if (deps?.runMcpDemo) {
      const result = await deps.runMcpDemo({ json: parsed.json });
      if (parsed.json) console.log(JSON.stringify(result, null, 2));
      return 0;
    }

    const repoRoot = resolveRepoRootFromCli();
    const gstScript = path.join(repoRoot, "examples", "mcp-sandboxes", "gst-sandbox-server.mjs");
    const apiSetuScript = path.join(
      repoRoot,
      "examples",
      "mcp-sandboxes",
      "apisetu-sandbox-server.mjs",
    );
    if (!fs.existsSync(gstScript) || !fs.existsSync(apiSetuScript)) {
      console.error(
        `MCP sandbox stdio servers not found under ${path.join(repoRoot, "examples", "mcp-sandboxes")}.`,
      );
      return 1;
    }

    const vault = new DomainBoundMemoryVault("karta/cli-mcp-demo/");
    const gstCanary = "KARTA_CLI_MCP_GST_CANARY_49201";
    const apiSetuCanary = "KARTA_CLI_MCP_APISETU_CANARY_88312";
    vault.setSecret(GST_SANDBOX_VAULT_KEYS.clientSecret, gstCanary, [NIC_GST_SANDBOX_DOMAIN]);
    vault.setSecret(API_SETU_SANDBOX_VAULT_KEYS.apiKey, apiSetuCanary, [API_SETU_SANDBOX_DOMAIN]);

    const driver = new McpClientDriver({
      vaultResolver: vault,
      activeVaultSecrets: {
        [GST_SANDBOX_VAULT_KEYS.clientSecret]: gstCanary,
        [API_SETU_SANDBOX_VAULT_KEYS.apiKey]: apiSetuCanary,
      },
    });

    const summary: Record<string, unknown> = {
      transport: "stdio",
      servers: [],
      checks: {},
    };

    try {
      driver.registerServer({
        id: GST_SANDBOX_SERVER_ID,
        name: "GST NIC e-Invoice Sandbox (stdio)",
        transport: "stdio",
        command: process.execPath,
        args: [gstScript],
        targetDomain: NIC_GST_SANDBOX_DOMAIN,
        sandboxMode: "offline_simulator",
        useJobObject: true,
      });
      driver.registerServer({
        id: API_SETU_SANDBOX_SERVER_ID,
        name: "API Setu Sandbox (stdio)",
        transport: "stdio",
        command: process.execPath,
        args: [apiSetuScript],
        targetDomain: API_SETU_SANDBOX_DOMAIN,
        sandboxMode: "offline_simulator",
        useJobObject: true,
      });

      const gstInit = await driver.connect(GST_SANDBOX_SERVER_ID);
      const apiSetuInit = await driver.connect(API_SETU_SANDBOX_SERVER_ID);
      const gstTools = await driver.listTools(GST_SANDBOX_SERVER_ID);
      const apiSetuTools = await driver.listTools(API_SETU_SANDBOX_SERVER_ID);

      summary["servers"] = [
        {
          id: GST_SANDBOX_SERVER_ID,
          name: gstInit.serverInfo.name,
          version: gstInit.serverInfo.version,
          toolCount: gstTools.length,
        },
        {
          id: API_SETU_SANDBOX_SERVER_ID,
          name: apiSetuInit.serverInfo.name,
          version: apiSetuInit.serverInfo.version,
          toolCount: apiSetuTools.length,
        },
      ];

      const gstLookup = await driver.callTool({
        server: GST_SANDBOX_SERVER_ID,
        tool: "gst_lookup_gstin",
        args: { gstin: DEMO_GST_GSTIN_KA },
      });
      const irnStatus = await driver.callTool({
        server: GST_SANDBOX_SERVER_ID,
        tool: "gst_get_irn_status",
        args: { irn: DEMO_GST_IRN },
      });
      const dlVerify = await driver.callTool({
        server: API_SETU_SANDBOX_SERVER_ID,
        tool: "apisetu_verify_dl",
        args: { dlNo: "DL0120190012345", dob: "15-08-1995" },
      });

      const deniedIrn = await driver.callTool(
        {
          server: GST_SANDBOX_SERVER_ID,
          tool: "gst_generate_irn",
          args: {
            docNo: "INV-CLI-001",
            docDate: "12/12/2026",
            sellerGstin: DEMO_GST_GSTIN_KA,
            buyerGstin: "27AABCU9603R1ZM",
            totalValue: 25000,
          },
        },
        {
          onApprovalRequired: async () => ({
            approved: false,
            channel: "ui",
            respondedAt: new Date().toISOString(),
          }),
        },
      );
      const t2DeniedBlocked = deniedIrn.ok === false && deniedIrn.blocked === true && deniedIrn.tier === "T2";

      const voiceRejectedPull = await driver.callTool(
        {
          server: API_SETU_SANDBOX_SERVER_ID,
          tool: "apisetu_pull_certificate",
          args: {
            issuerId: "in.gov.incometax",
            docType: "PANCR",
            docNumber: "ABCDE1234F",
            consent: true,
          },
        },
        {
          onApprovalRequired: async () => ({
            approved: true,
            channel: "voice_ptt",
            respondedAt: new Date().toISOString(),
          }),
        },
      );
      const t3VoiceRejected =
        voiceRejectedPull.ok === false &&
        voiceRejectedPull.blocked === true &&
        voiceRejectedPull.tier === "T3";

      const allowedCred = vault.resolveForTarget(
        GST_SANDBOX_VAULT_KEYS.clientSecret,
        NIC_GST_SANDBOX_DOMAIN,
      );
      const refusedWrongDomain = vault.resolveForTarget(
        GST_SANDBOX_VAULT_KEYS.clientSecret,
        "evil.example.com",
      );
      const wrongDomainRefused =
        allowedCred.allowed === true && refusedWrongDomain.allowed === false;

      const allWrapped = [gstLookup, irnStatus, dlVerify].every(
        (r) => r.untrusted && r.redacted && r.wrappedOutput.startsWith("<untrusted_mcp_output "),
      );
      const leakedCanary = [gstLookup.wrappedOutput, irnStatus.wrappedOutput, dlVerify.wrappedOutput].some(
        (s) => s.includes(gstCanary) || s.includes(apiSetuCanary),
      );

      summary["checks"] = {
        t0AllowlistPass: gstLookup.ok && irnStatus.ok && dlVerify.ok,
        sandboxMode: gstLookup.sandboxMode,
        t2DeniedBlocked,
        t3VoiceRejected,
        wrongDomainRefused,
        untrustedFirewallWrapped: allWrapped,
        secretLeaks: leakedCanary ? 1 : 0,
      };
      summary["passed"] =
        gstLookup.ok &&
        irnStatus.ok &&
        dlVerify.ok &&
        t2DeniedBlocked &&
        t3VoiceRejected &&
        wrongDomainRefused &&
        allWrapped &&
        !leakedCanary;
    } finally {
      await driver.close();
    }

    if (parsed.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log("Karta MCP Sandbox Demo (GST NIC e-Invoice + API Setu — stdio JSON-RPC 2.0):\n");
      console.log(JSON.stringify(summary, null, 2));
    }
    return summary["passed"] ? 0 : 1;
  } catch (err) {
    console.error(`MCP demo failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

export async function runCli(
  argv: string[],
  deps?: CliDependencies,
): Promise<number> {
  const parsed = parseCliArgs(argv);
  const wantsHelp = parsed.help || argv.includes("--help") || argv.includes("-h");
  if (parsed.error && !wantsHelp) {
    console.error(parsed.error);
    return 1;
  }

  if (parsed.version) {
    console.log(`karta ${CORE_DAEMON_VERSION}`);
    return 0;
  }

  const explicitConfigPath = parsed.configPath;
  const configPath = explicitConfigPath ?? getDefaultConfigPath();
  const roleFlag = parsed.roleFlag;
  const force = parsed.force;
  const yes = parsed.yes;
  const readFromStdin = parsed.readFromStdin;
  const [cmd, sub, ...rest] = parsed.positionals;

  if (cmd === "help" || wantsHelp) {
    printHelp();
    return 0;
  }

  if (!cmd) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      return runInteractiveAgentSession({
        configPath,
        keyStore: createDefaultKeyStore(),
        maxSteps: parsed.maxSteps,
        auditDbPath: parsed.auditDbPath,
        debug: parsed.debug,
      });
    }
    printHelp();
    return 0;
  }

  if (cmd === "models") {
    if (sub === "list") {
      return printModelsList();
    }
    console.error("Usage: karta models list");
    return 1;
  }

  const keyStore = createDefaultKeyStore();

  if (cmd === "start" || cmd === "chat") {
    const initialPrompt = [sub, ...rest].filter(Boolean).join(" ").trim();
    return runInteractiveAgentSession({
      configPath,
      keyStore,
      initialPrompt: initialPrompt || undefined,
      maxSteps: parsed.maxSteps,
      auditDbPath: parsed.auditDbPath,
      debug: parsed.debug,
    });
  }

  if (cmd === "daemon") return handleDaemon(sub, configPath, parsed, keyStore);
  if (cmd === "tier") return handleTier(sub, configPath, parsed);
  if (cmd === "service") return handleService(sub, parsed);
  if (cmd === "telegram") return handleTelegram(sub, rest, configPath, parsed, keyStore);

  if (cmd === "setup") {
    return runSetupWizard({
      configPath,
      keyStore,
      runVerification: (cfgPath, roles) =>
        executeBrainTest(cfgPath, roles ?? (["fast", "planner", "vision"] as const), keyStore),
    });
  }

  if (cmd === "init") {
    if (!yes && !force && !explicitConfigPath && process.stdin.isTTY && process.stdout.isTTY) {
      return runSetupWizard({
        configPath,
        keyStore,
        runVerification: (cfgPath, roles) =>
          executeBrainTest(cfgPath, roles ?? (["fast", "planner", "vision"] as const), keyStore),
      });
    }
    if (fs.existsSync(configPath) && !force) {
      console.log(`Config already exists at ${configPath} (pass --force to overwrite).`);
      return 0;
    }
    writeDefaultConfigTemplate(configPath);
    console.log(`Wrote local-only default config to ${configPath}`);
    return 0;
  }

  if (cmd === "keys") return handleKeys(sub, rest, configPath, readFromStdin, keyStore);
  if (cmd === "vault") return handleVault(sub, rest, parsed);
  if (cmd === "host") return handleHost(sub, parsed);
  if (cmd === "voice") return handleVoice(sub, rest, configPath, parsed, keyStore, deps);
  if (cmd === "ocr") return handleOcr(sub, rest, parsed, deps);
  if (cmd === "brain") return handleBrain(sub, rest, configPath, roleFlag, keyStore);
  if (cmd === "audit") return handleAudit(sub, rest, configPath, parsed);
  if (cmd === "bench") return handleBench(sub, parsed, keyStore, deps);
  if (cmd === "mcp") return handleMcp(sub, parsed, deps);
  if (cmd === "run") {
    const commandText = [sub, ...rest].filter(Boolean).join(" ").trim();
    return handleRun(commandText, configPath, parsed, keyStore);
  }

  console.error(`Unknown command: "${cmd}"`);
  printHelp();
  return 1;
}

const isDirectExecution = (() => {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  if (argv1.endsWith("cli.js") || argv1.endsWith("cli.ts")) return true;
  try {
    const resolvedArgv = fs.realpathSync(argv1).toLowerCase();
    const resolvedSelf = fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
    return resolvedArgv === resolvedSelf;
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
