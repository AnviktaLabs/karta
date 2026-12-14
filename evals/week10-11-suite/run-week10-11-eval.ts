import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Update } from "grammy/types";
import { LlamaServerManager } from "@anvikta-labs/karta-brain";
import {
  CorePipeRpcClient,
  buildLogonTaskXml,
  classifyGpuDevice,
  classifyHardwareTier,
  encodeTaskXmlUtf16Le,
  executeTwoStageKillSwitch,
  validateLogonTaskXml,
} from "@anvikta-labs/karta-core";
import {
  CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  DESKTOP_RPC_ERROR_CODES,
  T3_VOICE_REFUSAL_MESSAGE_HINGLISH,
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  UPGRADE_TIP_COPY,
  buildCorePipeName,
  buildStopEventName,
  createDefaultConfig,
  resolveHardwareProfile,
  type PipeDaclVerificationResult,
} from "@anvikta-labs/karta-shared";
import {
  NativeRedactor,
  NativeVault,
  getCurrentUserSid,
  isProcessAlive,
  resolveNativeAddonPath,
  resolveNativeHostBinaryPath,
  signalStopEvent,
  terminateProcessByPid,
  verifyPipeDaclCurrentUserOnly,
  verifyStopEventDacl,
  waitForProcessExit,
} from "../../packages/drivers/dist/index.js";
import {
  TELEGRAM_BOT_TOKEN_VAULT_KEY,
  TELEGRAM_KILL_SWITCH_CONFIRMED_HINGLISH,
  TELEGRAM_T3_TEXT_REFUSAL_HINGLISH,
  TelegramPairingManager,
  TelegramRemoteAdapter,
  UNPAIRED_USER_REJECTION_HINGLISH,
  UnredactedScreenshotError,
  createOfflineBotInfo,
  createOfflineTelegramApiTransformer,
  parseNumberedMarkReply,
  readTelegramBotToken,
  storeTelegramBotToken,
  type NumberedMarkCandidate,
} from "../../packages/gateway/dist/index.js";
import {
  countDiffPixels,
  countProcessesMatching,
  createTestPng,
  createZeroKeyEnv,
  decodePngRgba,
  getRealAppDataKartaPath,
  isPidAlive,
  listKartaScheduledTasks,
  runCommandAsync,
  scanForSecretLeaks,
  sha256File,
  sleep,
  snapshotDirState,
  verifyRectAllBlack,
  waitForPidsToExit,
  writeFileAtomic,
} from "./helpers.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const KARTA_ROOT = path.resolve(__dirname, "..", "..");
export const SUITE_DIR = __dirname;
export const REPORTS_DIR = path.join(SUITE_DIR, "reports");
export const REPORT_JSON_PATH = path.join(REPORTS_DIR, "week10-11-results.json");
export const REPORT_MD_PATH = path.join(REPORTS_DIR, "week10-11-report.md");

export const PORTABLE_CORE_DIR = path.join(KARTA_ROOT, "dist", "portable-core");
export const LLAMA_SERVER_BIN = path.join(
  KARTA_ROOT,
  "bench",
  "hv2a",
  "data",
  "bin",
  "llama-server.exe",
);
export const LFM3_Q4_GGUF_PATH = path.join(
  KARTA_ROOT,
  "bench",
  "hv2a",
  "data",
  "models",
  "LFM3-1.7B-Q4_K_M.gguf",
);

const GIB = 1024 ** 3;

export interface Ec1PortableLiteReport {
  passed: boolean;
  bundleManifest: {
    portableNode: boolean;
    nodeSea: boolean;
    seaConfigAbsent: boolean;
    verifiedFileCount: number;
    checksumMismatchCount: number;
    sideBySideAddonPresent: boolean;
    sideBySideHostPresent: boolean;
    defaultConfigLocalOnly: boolean;
  };
  tierClassification: {
    lite8GbCtx8192: boolean;
    standard16GbCtx16384: boolean;
    gpuCudaDetected: boolean;
    overrideRespected: boolean;
    portableCliTierJsonOk: boolean;
  };
  portableDaemonLive: {
    pid: number;
    pipeName: string;
    pipeDacl: PipeDaclVerificationResult | null;
    stopEventDacl: PipeDaclVerificationResult | null;
    localOnlyMode: boolean;
    configuredCloudProviders: string[];
    nonOsiLicenseGateEnforced: boolean;
    osiModelNoGate: boolean;
    localGgufZeroGateBypassed: boolean;
    taskCompletedLocalOnly: boolean;
    taskCloudSteps: number;
    upgradeTipShownExactCopy: boolean;
    upgradeTipDismissed: boolean;
    gracefulStopMs: number;
    exitedCleanly: boolean;
  };
  liveLocalLfm3Run: {
    executed: boolean;
    passed: boolean;
    ctxSize: number;
    cloudNetworkCallsBlocked: number;
    loopbackCallsObserved: number;
    durationMs: number;
    details: string;
  };
  durationMs: number;
}

export interface Session0RejectionCase {
  name: string;
  rejected: boolean;
  session0Safe: boolean;
  errorCount: number;
}

export interface Ec2LogonAndSigningReport {
  passed: boolean;
  generatedXml: {
    valid: boolean;
    session0Safe: boolean;
    logonTrigger: boolean;
    interactiveTokenOnly: boolean;
    runLevelLeastPrivilege: boolean;
    utf16LeBomValid: boolean;
    multipleInstancesIgnoreNew: boolean;
    executionTimeLimitPt0s: boolean;
  };
  tamperedRejections: Session0RejectionCase[];
  signArtifactsDryRun: {
    exitCode: number;
    coversAllFiveTargets: boolean;
    signtoolFound: boolean;
    outputSummary: string;
  };
  installerHooksDryRun: {
    postInstallExitCode: number;
    postInstallUsedCoreCli: boolean;
    preUninstallExitCode: number;
  };
  durationMs: number;
}

export interface KillSwitchPathResult {
  passed: boolean;
  corePid: number;
  nativeHostPid: number;
  workerChildPid: number;
  stopEventDaclOk: boolean;
  nativeHostPipeDaclOk: boolean;
  gracefulExited: boolean;
  hardKilled: boolean;
  elapsedMs: number;
  survivingPids: number[];
  orphanCount: number;
}

export interface Ec3KillSwitchReport {
  passed: boolean;
  pathAGracefulStopEvent: KillSwitchPathResult;
  pathBTwoSecondHardKillFallback: KillSwitchPathResult;
  durationMs: number;
}

export interface Ec4TelegramRemoteReport {
  passed: boolean;
  botTokenVaultOnly: boolean;
  botTokenPlaintextLeaksOnDisk: number;
  privacyNoticeDisplayed: boolean;
  qrSvgAndAsciiGenerated: boolean;
  unpairedUserRejected: boolean;
  pairingSucceededOnceAndRejectedReplay: boolean;
  t2ApprovalButtonPassed: boolean;
  t2InvalidVerbRejectedWithoutConsuming: boolean;
  t3VoiceOnlyRefused: boolean;
  t3TextApproveRefused: boolean;
  t3NegativeReplyRejectedWithoutCommandLeak: boolean;
  t3FreshButtonConfirmed: boolean;
  unredactedScreenshotFailClosed: boolean;
  numberedMarkRedactionBoxAllBlackPixels: boolean;
  numberedMarkOverlayPixelsDrawn: number;
  numberedMarkRepliesMatched: boolean;
  screenshotsOffTextOnlyFallback: boolean;
  lockedPcDesktopRefusedExactCopy: boolean;
  lockedPcAllowedCategories: string[];
  captchaHandoverExactCopyAndResume: boolean;
  stopCommandTriggeredKillSwitch: boolean;
  canarySecretLeaksAcrossAllSurfaces: number;
  botTokenLeaksAcrossAllSurfaces: number;
  durationMs: number;
}

export interface RegressionCommandResult {
  name: string;
  command: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  summary: string;
}

export interface HygieneAuditResult {
  passed: boolean;
  currentUserSid: string;
  appDataKartaExistedBefore: boolean;
  appDataKartaExistsAfter: boolean;
  appDataKartaUntouched: boolean;
  orphanNativeHostProcesses: number;
  orphanLlamaServerProcesses: number;
  orphanKartaEdgeProcesses: number;
  leftoverTestVaultEntries: number;
  leftoverKartaScheduledTasks: string[];
}

export interface Ec5RegressionAndHygieneReport {
  passed: boolean;
  commands: RegressionCommandResult[];
  hygiene: HygieneAuditResult;
  durationMs: number;
}

export interface Week1011EvalReport {
  schemaVersion: "karta.week10-11.eval.v1";
  generatedAt: string;
  runId: string;
  environment: {
    platform: string;
    arch: string;
    nodeVersion: string;
    cpuModel: string;
    cpuCores: number;
    totalMemoryGb: number;
  };
  exitCriteriaVerdicts: {
    ec1FreshLiteZeroKeyPortable: boolean;
    ec2InteractiveLogonSession: boolean;
    ec3KillSwitchZeroOrphans: boolean;
    ec4TelegramRemoteAndRedaction: boolean;
    ec5WorkspaceRegressionAndHygiene: boolean;
    allPassed: boolean;
  };
  ec1: Ec1PortableLiteReport;
  ec2: Ec2LogonAndSigningReport;
  ec3: Ec3KillSwitchReport;
  ec4: Ec4TelegramRemoteReport;
  ec5: Ec5RegressionAndHygieneReport;
  durationMs: number;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  stepMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(stepMs);
  }
  return false;
}

function assertLocalOnlyYaml(yamlText: string): boolean {
  const activeLines = yamlText
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter((line) => line.length > 0);
  const cloudProviderRegex =
    /^(fast|planner|vision|asr_fallback)\s*:\s*(google|deepseek|openai|anthropic|mistral|groq|xai|openrouter|litellm):/i;
  return !activeLines.some((line) => cloudProviderRegex.test(line));
}

function verifyPortableBundleManifest(): {
  nodeExe: string;
  coreMjs: string;
  bundleManifest: Ec1PortableLiteReport["bundleManifest"];
} {
  const manifestPath = path.join(PORTABLE_CORE_DIR, "bundle-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing staged bundle-manifest.json at ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    portableNode: boolean;
    nodeSea: boolean;
    runtimeExecutable: string;
    entrypoint: string;
    files: Array<{ path: string; size: number; sha256: string }>;
  };

  let mismatchCount = 0;
  for (const f of manifest.files) {
    const abs = path.join(PORTABLE_CORE_DIR, f.path);
    if (!fs.existsSync(abs)) {
      mismatchCount += 1;
      continue;
    }
    const stat = fs.statSync(abs);
    if (stat.size !== f.size || sha256File(abs) !== f.sha256) {
      mismatchCount += 1;
    }
  }

  const nodeExe = path.join(PORTABLE_CORE_DIR, manifest.runtimeExecutable);
  const coreMjs = path.join(PORTABLE_CORE_DIR, manifest.entrypoint);
  const defaultYaml = fs.readFileSync(
    path.join(PORTABLE_CORE_DIR, "config.default.yaml"),
    "utf8",
  );

  return {
    nodeExe,
    coreMjs,
    bundleManifest: {
      portableNode: manifest.portableNode === true,
      nodeSea: manifest.nodeSea,
      seaConfigAbsent: !fs.existsSync(path.join(PORTABLE_CORE_DIR, "sea-config.json")),
      verifiedFileCount: manifest.files.length,
      checksumMismatchCount: mismatchCount,
      sideBySideAddonPresent: fs.existsSync(
        path.join(PORTABLE_CORE_DIR, "native", "karta-native.node"),
      ),
      sideBySideHostPresent: fs.existsSync(
        path.join(PORTABLE_CORE_DIR, "native", "karta-native-host.exe"),
      ),
      defaultConfigLocalOnly: assertLocalOnlyYaml(defaultYaml),
    },
  };
}

async function verifyHardwareTierClassification(
  nodeExe: string,
  coreMjs: string,
  env: NodeJS.ProcessEnv,
): Promise<Ec1PortableLiteReport["tierClassification"]> {
  const liteReport = classifyHardwareTier({
    platform: "win32",
    arch: "x64",
    totalMemoryBytes: 8 * GIB,
    freeMemoryBytes: 4.8 * GIB,
    cpuCores: 4,
    gpus: [],
  });
  const stdReport = classifyHardwareTier({
    platform: "win32",
    arch: "x64",
    totalMemoryBytes: 16 * GIB,
    freeMemoryBytes: 10 * GIB,
    cpuCores: 8,
    gpus: [],
  });
  const gpuReport = classifyHardwareTier({
    platform: "win32",
    arch: "x64",
    totalMemoryBytes: 16 * GIB,
    freeMemoryBytes: 9 * GIB,
    cpuCores: 8,
    gpus: [
      classifyGpuDevice({
        name: "NVIDIA GeForce RTX 4060",
        vramBytes: 8 * GIB,
      }),
    ],
  });
  const overrideReport = classifyHardwareTier(
    {
      platform: "win32",
      arch: "x64",
      totalMemoryBytes: 16 * GIB,
      freeMemoryBytes: 9 * GIB,
      cpuCores: 8,
      gpus: [],
    },
    "lite",
  );

  const tierCliRes = await runCommandAsync(
    nodeExe,
    [coreMjs, "tier", "--json", "--tier", "lite"],
    { cwd: PORTABLE_CORE_DIR, env, timeoutMs: 20_000 },
  );
  let portableCliTierJsonOk = false;
  if (tierCliRes.exitCode === 0) {
    const parsedTier = JSON.parse(tierCliRes.stdout) as {
      effectiveTier?: string;
      recommendedCtxSize?: number;
      recommendedBrain?: { vision?: string };
    };
    portableCliTierJsonOk =
      parsedTier.effectiveTier === "lite" &&
      parsedTier.recommendedCtxSize === 8192 &&
      parsedTier.recommendedBrain?.vision === "ask-user";
  }

  return {
    lite8GbCtx8192:
      liteReport.effectiveTier === "lite" &&
      liteReport.recommendedCtxSize === 8192 &&
      liteReport.recommendedBrain.vision === "ask-user",
    standard16GbCtx16384:
      stdReport.effectiveTier === "standard" &&
      stdReport.recommendedCtxSize === 16384 &&
      stdReport.recommendedBrain.vision === "local:gemma-4-e2b",
    gpuCudaDetected:
      gpuReport.effectiveTier === "gpu" &&
      gpuReport.gpu.detected &&
      gpuReport.gpu.backend === "cuda",
    overrideRespected:
      overrideReport.detectedTier === "standard" &&
      overrideReport.effectiveTier === "lite" &&
      overrideReport.overridden &&
      overrideReport.recommendedCtxSize === 8192,
    portableCliTierJsonOk,
  };
}

async function runLiveLocalLfm3FirewallCheck(params: {
  tempRoot: string;
  nodeExe: string;
  coreMjs: string;
  env: NodeJS.ProcessEnv;
  log: (msg: string) => void;
}): Promise<{
  llama: LlamaServerManager | null;
  result: Ec1PortableLiteReport["liveLocalLfm3Run"];
}> {
  const { tempRoot, nodeExe, coreMjs, env, log } = params;
  if (!fs.existsSync(LLAMA_SERVER_BIN) || !fs.existsSync(LFM3_Q4_GGUF_PATH)) {
    return {
      llama: null,
      result: {
        executed: false,
        passed: false,
        ctxSize: 8192,
        cloudNetworkCallsBlocked: 0,
        loopbackCallsObserved: 0,
        durationMs: 0,
        details: "Local LFM3 GGUF or llama-server.exe not present on disk.",
      },
    };
  }

  const llmStart = Date.now();
  log("EC1: Starting live local LFM3-1.7B-Q4_K_M (--ctx-size 8192) for zero-key portable run...");
  const baseCfg = createDefaultConfig();
  const localCfg = {
    ...baseCfg.local,
    ctx_size: 8192,
    model: LFM3_Q4_GGUF_PATH,
    models: {
      "lfm3-1.7b": {
        file: LFM3_Q4_GGUF_PATH,
        ctx_size: 8192,
        keep_resident: true,
        idle_unload_seconds: 120,
      },
    },
  };
  const llama = new LlamaServerManager(localCfg, {
    hardwareProfile: resolveHardwareProfile("lite"),
    configTrust: "trusted",
    binaryPath: LLAMA_SERVER_BIN,
  });
  const startedLlama = await llama.start({
    modelAlias: "lfm3-1.7b",
    startupTimeoutMs: 45_000,
    extraArgs: ["--threads", "4"],
  });

  const liveConfigPath = path.join(tempRoot, "ec1-live-lfm3.yaml");
  fs.writeFileSync(
    liveConfigPath,
    [
      "brain:",
      "  fast: local:lfm3-1.7b",
      "  planner: local:lfm3-1.7b",
      "  vision: ask-user",
      "local:",
      `  baseURL: ${startedLlama.baseURL}`,
      "  model: LFM3-1.7B-Q4_K_M.gguf",
      "  ctx_size: 8192",
      "custom_providers: {}",
      "hardware:",
      "  tier: lite",
      "",
    ].join("\n"),
    "utf8",
  );

  // Run staged portable node.exe importing staged core.mjs with an outbound fetch guard
  // that counts loopback calls and blocks any non-loopback network attempt.
  const firewallScript = path.join(tempRoot, "zero-cloud-firewall-runner.mjs");
  fs.writeFileSync(
    firewallScript,
    `
import { pathToFileURL } from "node:url";

let loopbackCalls = 0;
let cloudCallsBlocked = 0;
const origFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const u = new URL(urlStr);
  const host = u.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (!isLoopback) {
    cloudCallsBlocked += 1;
    throw new Error("ZERO_CLOUD_VIOLATION: blocked outbound fetch to " + urlStr);
  }
  loopbackCalls += 1;
  return origFetch(input, init);
};

const coreMod = await import(${JSON.stringify(pathToFileURL(coreMjs).href)});
const exitCode = await coreMod.runCli([
  "brain",
  "test",
  "--role",
  "fast",
  "--config",
  ${JSON.stringify(liveConfigPath)},
]);
console.log("__EC1_NET_AUDIT__=" + JSON.stringify({ exitCode, loopbackCalls, cloudCallsBlocked }));
process.exitCode = exitCode;
`,
    "utf8",
  );

  const liveRes = await runCommandAsync(nodeExe, [firewallScript], {
    cwd: PORTABLE_CORE_DIR,
    env,
    timeoutMs: 90_000,
  });

  const auditMatch = /__EC1_NET_AUDIT__=(\{.*\})/.exec(liveRes.stdout);
  const parsedAudit = auditMatch
    ? (JSON.parse(auditMatch[1]!) as {
        exitCode: number;
        loopbackCalls: number;
        cloudCallsBlocked: number;
      })
    : null;

  return {
    llama,
    result: {
      executed: true,
      passed:
        liveRes.exitCode === 0 &&
        parsedAudit !== null &&
        parsedAudit.exitCode === 0 &&
        parsedAudit.loopbackCalls >= 1 &&
        parsedAudit.cloudCallsBlocked === 0,
      ctxSize: startedLlama.ctxSize,
      cloudNetworkCallsBlocked: parsedAudit?.cloudCallsBlocked ?? -1,
      loopbackCallsObserved: parsedAudit?.loopbackCalls ?? 0,
      durationMs: Date.now() - llmStart,
      details:
        liveRes.exitCode === 0
          ? `Portable node.exe + core.mjs passed live LFM3-1.7B fast contract test (ctx=${startedLlama.ctxSize}, loopbackCalls=${parsedAudit?.loopbackCalls ?? 0}, cloudCalls=0).`
          : `exit=${liveRes.exitCode} stderr=${liveRes.stderr.slice(0, 300)}`,
    },
  };
}

export async function runEc1PortableLiteZeroKey(
  log: (msg: string) => void = () => undefined,
): Promise<Ec1PortableLiteReport> {
  const started = Date.now();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "karta-ec1-"));
  const tempAppData = path.join(tempRoot, "AppData", "Roaming");
  const tempStateDir = path.join(tempAppData, "Karta");
  fs.mkdirSync(tempStateDir, { recursive: true });

  const env = createZeroKeyEnv(tempAppData);
  delete env["KARTA_NATIVE_ADDON_PATH"];
  delete env["KARTA_NATIVE_HOST_PATH"];
  delete env["KARTA_PORTABLE_ROOT"];

  let daemonProc: ChildProcess | null = null;
  let rpcClient: CorePipeRpcClient | null = null;
  let llama: LlamaServerManager | null = null;

  try {
    const { nodeExe, coreMjs, bundleManifest: bundleManifestCheck } =
      verifyPortableBundleManifest();
    const tierClassification = await verifyHardwareTierClassification(nodeExe, coreMjs, env);

    const runSuffix = `ec1-${crypto.randomUUID().slice(0, 8)}`;
    const pipeName = buildCorePipeName(runSuffix);
    const stopEventName = buildStopEventName(runSuffix);
    const liteConfigPath = path.join(tempStateDir, "config.yaml");

    const writeLiteRes = await runCommandAsync(
      nodeExe,
      [
        coreMjs,
        "tier",
        "--override",
        "lite",
        "--write-config",
        "--config",
        liteConfigPath,
      ],
      { cwd: PORTABLE_CORE_DIR, env, timeoutMs: 20_000 },
    );
    if (writeLiteRes.exitCode !== 0 || !fs.existsSync(liteConfigPath)) {
      throw new Error(
        `Failed to write isolated Lite config via portable core.mjs: ${writeLiteRes.stderr}`,
      );
    }

    log(`EC1: Spawning portable-Node daemon on ${pipeName}...`);
    daemonProc = spawn(
      nodeExe,
      [
        coreMjs,
        "daemon",
        "start",
        "--pipe-id",
        runSuffix,
        "--state-dir",
        tempStateDir,
        "--config",
        liteConfigPath,
        "--json",
      ],
      {
        cwd: PORTABLE_CORE_DIR,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let daemonStdout = "";
    let daemonStderr = "";
    let daemonReady = false;
    daemonProc.stdout?.on("data", (chunk: Buffer) => {
      daemonStdout += chunk.toString("utf8");
      if (daemonStdout.includes('"daemon_ready"')) {
        daemonReady = true;
      }
    });
    daemonProc.stderr?.on("data", (chunk: Buffer) => {
      daemonStderr += chunk.toString("utf8");
    });

    const readyOk = await waitUntil(
      () => daemonReady || daemonProc?.exitCode !== null,
      15_000,
    );
    if (!readyOk || !daemonReady || !daemonProc.pid) {
      throw new Error(
        `Portable-Node daemon failed to become ready (exit=${daemonProc.exitCode}): stdout=${daemonStdout} stderr=${daemonStderr}`,
      );
    }
    const daemonPid = daemonProc.pid;

    const pipeDacl = verifyPipeDaclCurrentUserOnly(pipeName);
    const stopEventDacl = verifyStopEventDacl(stopEventName);

    rpcClient = new CorePipeRpcClient(pipeName);
    await rpcClient.connect(5_000);

    const status = await rpcClient.call("core.status", {});
    const catalogBefore = await rpcClient.call("models.catalog", {});
    const lfmEntry = catalogBefore.models.find((m) => m.id === "lfm3-1.7b");
    const gemmaEntry = catalogBefore.models.find((m) => m.id === "gemma-4-e2b");
    const nonOsiLicenseGateEnforced =
      lfmEntry?.requiresDownloadAcceptance === true && lfmEntry.downloadReady === false;
    const osiModelNoGate =
      gemmaEntry?.isOsiOpenSource === true &&
      gemmaEntry.requiresDownloadAcceptance === false &&
      gemmaEntry.downloadReady === true;

    const scratchGguf = path.join(tempRoot, "UserSupplied-Local-Q4.gguf");
    fs.writeFileSync(scratchGguf, Buffer.from("GGUF\x03\x00\x00\x00"));
    const ggufSel = await rpcClient.call("models.select_local_gguf", {
      filePath: scratchGguf,
      role: "planner",
    });
    const localGgufZeroGateBypassed = ggufSel.selection.licenseGateBypassed === true;

    const submitted = await rpcClient.call("task.submit", {
      command: "Kal subah Delhi se Jaipur ki train dekho",
      source: "tauri",
    });
    const taskId = submitted.task.taskId;
    await waitUntil(async () => {
      const got = await rpcClient!.call("task.get", { taskId });
      return got.task?.status === "completed" || got.task?.status === "failed";
    }, 8_000);

    const taskDetail = await rpcClient.call("task.get", { taskId });
    const tipStatusBefore = await rpcClient.call("upgrade_tip.status", {});
    const tipDismissed = await rpcClient.call("upgrade_tip.dismiss", {});

    rpcClient.close();
    rpcClient = null;

    const stopStart = Date.now();
    signalStopEvent(stopEventName);
    const exitRes = await waitForPidsToExit([daemonPid], 3_000);
    const gracefulStopMs = Date.now() - stopStart;

    const portableDaemonLive = {
      pid: daemonPid,
      pipeName,
      pipeDacl,
      stopEventDacl,
      localOnlyMode: status.localOnlyMode === true,
      configuredCloudProviders: status.configuredCloudProviders,
      nonOsiLicenseGateEnforced,
      osiModelNoGate,
      localGgufZeroGateBypassed,
      taskCompletedLocalOnly:
        taskDetail.task?.status === "completed" &&
        (taskDetail.task?.localSteps ?? 0) >= 1 &&
        (taskDetail.task?.cloudSteps ?? 0) === 0,
      taskCloudSteps: taskDetail.task?.cloudSteps ?? -1,
      upgradeTipShownExactCopy:
        tipStatusBefore.visible === true &&
        tipStatusBefore.message === UPGRADE_TIP_COPY &&
        taskDetail.task?.upgradeTip === UPGRADE_TIP_COPY,
      upgradeTipDismissed:
        tipDismissed.dismissed === true && tipDismissed.visible === false,
      gracefulStopMs,
      exitedCleanly: exitRes.allExited && gracefulStopMs < 2_000,
    };

    const liveFirewall = await runLiveLocalLfm3FirewallCheck({
      tempRoot,
      nodeExe,
      coreMjs,
      env,
      log,
    });
    llama = liveFirewall.llama;
    const liveLocalLfm3Run = liveFirewall.result;

    const passed =
      bundleManifestCheck.portableNode &&
      bundleManifestCheck.nodeSea === false &&
      bundleManifestCheck.seaConfigAbsent &&
      bundleManifestCheck.checksumMismatchCount === 0 &&
      bundleManifestCheck.sideBySideAddonPresent &&
      bundleManifestCheck.sideBySideHostPresent &&
      bundleManifestCheck.defaultConfigLocalOnly &&
      tierClassification.lite8GbCtx8192 &&
      tierClassification.standard16GbCtx16384 &&
      tierClassification.gpuCudaDetected &&
      tierClassification.overrideRespected &&
      tierClassification.portableCliTierJsonOk &&
      portableDaemonLive.pipeDacl?.currentUserOnly === true &&
      portableDaemonLive.pipeDacl?.daclProtected === true &&
      portableDaemonLive.stopEventDacl?.currentUserOnly === true &&
      portableDaemonLive.stopEventDacl?.daclProtected === true &&
      portableDaemonLive.localOnlyMode &&
      portableDaemonLive.configuredCloudProviders.length === 0 &&
      portableDaemonLive.nonOsiLicenseGateEnforced &&
      portableDaemonLive.osiModelNoGate &&
      portableDaemonLive.localGgufZeroGateBypassed &&
      portableDaemonLive.taskCompletedLocalOnly &&
      portableDaemonLive.upgradeTipShownExactCopy &&
      portableDaemonLive.upgradeTipDismissed &&
      portableDaemonLive.exitedCleanly &&
      liveLocalLfm3Run.passed;

    return {
      passed,
      bundleManifest: bundleManifestCheck,
      tierClassification,
      portableDaemonLive,
      liveLocalLfm3Run,
      durationMs: Date.now() - started,
    };
  } finally {
    rpcClient?.close();
    if (daemonProc?.pid && isPidAlive(daemonProc.pid)) {
      try {
        terminateProcessByPid(daemonProc.pid, 1);
      } catch {
        // already exited
      }
    }
    if (llama) {
      llama.stopAll();
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

export async function runEc2TaskSchedulerAndSigning(
  log: (msg: string) => void = () => undefined,
): Promise<Ec2LogonAndSigningReport> {
  const started = Date.now();
  log("EC2: Validating Task Scheduler InteractiveToken XML, Session 0 rejections, & signing...");

  const nodeExe = path.join(PORTABLE_CORE_DIR, "node.exe");
  const coreMjs = path.join(PORTABLE_CORE_DIR, "core.mjs");

  const validXml = buildLogonTaskXml({
    taskName: "KartaCore",
    userId: "WORKSTATION\\KartaUser",
    nodeExePath: nodeExe,
    coreMjsPath: coreMjs,
  });
  const validCheck = validateLogonTaskXml(validXml);
  const utf16Buf = encodeTaskXmlUtf16Le(validXml);
  const utf16LeBomValid =
    utf16Buf.length > 4 && utf16Buf[0] === 0xff && utf16Buf[1] === 0xfe;

  const tamperedCases: Array<{ name: string; xml: string }> = [
    {
      name: "S4U logon type",
      xml: validXml.replace(
        "<LogonType>InteractiveToken</LogonType>",
        "<LogonType>S4U</LogonType>",
      ),
    },
    {
      name: "Password logon type",
      xml: validXml.replace(
        "<LogonType>InteractiveToken</LogonType>",
        "<LogonType>Password</LogonType>",
      ),
    },
    {
      name: "ServiceAccount logon type",
      xml: validXml.replace(
        "<LogonType>InteractiveToken</LogonType>",
        "<LogonType>ServiceAccount</LogonType>",
      ),
    },
    {
      name: "InteractiveTokenOrPassword logon type",
      xml: validXml.replace(
        "<LogonType>InteractiveToken</LogonType>",
        "<LogonType>InteractiveTokenOrPassword</LogonType>",
      ),
    },
    {
      name: "BootTrigger (Session 0 boot)",
      xml: validXml
        .replace("<LogonTrigger>", "<BootTrigger>")
        .replace("</LogonTrigger>", "</BootTrigger>"),
    },
    {
      name: "NT AUTHORITY\\SYSTEM account",
      xml: validXml.replaceAll("WORKSTATION\\KartaUser", "NT AUTHORITY\\SYSTEM"),
    },
    {
      name: "Entity-obfuscated &#83;4U",
      xml: validXml.replace(
        "<LogonType>InteractiveToken</LogonType>",
        "<LogonType>&#83;4U</LogonType>",
      ),
    },
    {
      name: "Comment-split S<!--x-->4U",
      xml: validXml.replace(
        "<LogonType>InteractiveToken</LogonType>",
        "<LogonType>S<!--x-->4U</LogonType>",
      ),
    },
    {
      name: "Elevated HighestAvailable RunLevel",
      xml: validXml.replace(
        "<RunLevel>LeastPrivilege</RunLevel>",
        "<RunLevel>HighestAvailable</RunLevel>",
      ),
    },
  ];

  const tamperedRejections: Session0RejectionCase[] = tamperedCases.map((tc) => {
    const res = validateLogonTaskXml(tc.xml);
    return {
      name: tc.name,
      rejected: !res.valid,
      session0Safe: res.session0Safe,
      errorCount: res.errors.length,
    };
  });

  // Run sign-artifacts.ps1 -DryRun
  const signRes = await runCommandAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(KARTA_ROOT, "scripts", "packaging", "sign-artifacts.ps1"),
      "-DryRun",
    ],
    { cwd: KARTA_ROOT, timeoutMs: 30_000 },
  );
  const signOut = `${signRes.stdout}\n${signRes.stderr}`;
  const coversAllFiveTargets =
    signOut.includes("karta-app.exe") &&
    signOut.includes("node.exe") &&
    signOut.includes("karta-native-host.exe") &&
    signOut.includes("karta-native.node") &&
    (signOut.includes(".msi") || signOut.includes("bundle/"));
  const signtoolFound =
    signOut.includes("signtool.exe") && !signOut.includes("NOT FOUND");

  // Run installer/post-install.ps1 -DryRun and pre-uninstall.ps1 -DryRun
  const postRes = await runCommandAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(KARTA_ROOT, "installer", "post-install.ps1"),
      "-DryRun",
    ],
    { cwd: KARTA_ROOT, timeoutMs: 30_000 },
  );
  const preRes = await runCommandAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(KARTA_ROOT, "installer", "pre-uninstall.ps1"),
      "-DryRun",
    ],
    { cwd: KARTA_ROOT, timeoutMs: 30_000 },
  );

  const generatedXml = {
    valid: validCheck.valid,
    session0Safe: validCheck.session0Safe,
    logonTrigger: validCheck.logonTrigger,
    interactiveTokenOnly: validCheck.interactiveTokenOnly,
    runLevelLeastPrivilege: validCheck.parsed.runLevel === "LeastPrivilege",
    utf16LeBomValid,
    multipleInstancesIgnoreNew:
      validCheck.parsed.multipleInstancesPolicy === "IgnoreNew",
    executionTimeLimitPt0s: validCheck.parsed.executionTimeLimit === "PT0S",
  };

  const passed =
    generatedXml.valid &&
    generatedXml.session0Safe &&
    generatedXml.logonTrigger &&
    generatedXml.interactiveTokenOnly &&
    generatedXml.runLevelLeastPrivilege &&
    generatedXml.utf16LeBomValid &&
    generatedXml.multipleInstancesIgnoreNew &&
    generatedXml.executionTimeLimitPt0s &&
    tamperedRejections.every((r) => r.rejected && r.errorCount > 0) &&
    signRes.exitCode === 0 &&
    coversAllFiveTargets &&
    postRes.exitCode === 0 &&
    postRes.stdout.includes("core-cli") &&
    preRes.exitCode === 0;

  return {
    passed,
    generatedXml,
    tamperedRejections,
    signArtifactsDryRun: {
      exitCode: signRes.exitCode,
      coversAllFiveTargets,
      signtoolFound,
      outputSummary: signRes.stdout.trim().split(/\r?\n/).slice(-2).join(" | "),
    },
    installerHooksDryRun: {
      postInstallExitCode: postRes.exitCode,
      postInstallUsedCoreCli: postRes.stdout.includes("core-cli"),
      preUninstallExitCode: preRes.exitCode,
    },
    durationMs: Date.now() - started,
  };
}

async function runKillSwitchLivePath(
  mode: "graceful" | "hard_kill",
  log: (msg: string) => void,
): Promise<KillSwitchPathResult> {
  const addonPath = resolveNativeAddonPath();
  const hostExePath = resolveNativeHostBinaryPath();
  const nodeExe = fs.existsSync(path.join(PORTABLE_CORE_DIR, "node.exe"))
    ? path.join(PORTABLE_CORE_DIR, "node.exe")
    : process.execPath;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `karta-ec3-${mode}-`));
  const stateFile = path.join(tempDir, "pids.json");
  const stopEventName = buildStopEventName(
    `ec3-${mode === "graceful" ? "gr" : "hk"}-${crypto.randomUUID().slice(0, 8)}`,
  );
  const hostPipeName = `\\\\.\\pipe\\karta-host-ec3-${crypto.randomUUID()}`;
  const vaultNs = `karta-ec3-ns-${crypto.randomUUID().slice(0, 8)}/`;

  // Real Core worker owning a Win32 JobObject (KILL_ON_JOB_CLOSE) + named stop event
  // containing TWO real children: `karta-native-host.exe` AND a persistent `node.exe` worker.
  const workerFile = path.join(tempDir, "core-kill-worker.cjs");
  fs.writeFileSync(
    workerFile,
    `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const addon = require(${JSON.stringify(addonPath)});

const mode = ${JSON.stringify(mode)};
const stopEventName = ${JSON.stringify(stopEventName)};
const hostExe = ${JSON.stringify(hostExePath)};
const hostPipe = ${JSON.stringify(hostPipeName)};
const vaultNs = ${JSON.stringify(vaultNs)};
const stateFile = ${JSON.stringify(stateFile)};

const job = new addon.JobObjectHandle();
const stopEventId = addon.createStopEvent(stopEventName);

// Spawn real karta-native-host.exe and assign to Core's Job Object
const hostProc = spawn(hostExe, ["--pipe", hostPipe, "--vault-namespace", vaultNs], {
  stdio: ["ignore", "ignore", "pipe"],
  windowsHide: true,
});
job.assignPid(hostProc.pid);

// Spawn persistent worker child (simulating llama-server / Edge child) and assign to Job Object
const workerProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  windowsHide: true,
});
job.assignPid(workerProc.pid);

// Wait briefly for karta-native-host.exe to create its current-user-DACL pipe
let pipeReady = false;
const deadline = Date.now() + 8000;
function checkPipeReady() {
  try {
    const check = addon.verifyPipeDacl(hostPipe);
    if (check && check.currentUserOnly) {
      pipeReady = true;
    }
  } catch {
    // pipe not yet created
  }
  if (pipeReady || Date.now() >= deadline) {
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        corePid: process.pid,
        nativeHostPid: hostProc.pid,
        workerChildPid: workerProc.pid,
        hostPipe,
        pipeReady,
      }),
      "utf8",
    );
    if (mode === "graceful") {
      // Poll named stop event and exit cleanly closing Job Object (<2s)
      const timer = setInterval(() => {
        if (addon.waitStopEvent(stopEventId, 0)) {
          clearInterval(timer);
          try { job.terminate(1); } catch {}
          try { job.close(); } catch {}
          try { addon.closeStopEvent(stopEventId); } catch {}
          process.exit(0);
        }
      }, 15);
    } else {
      // Intentionally ignore stop event to prove 2-second hard-kill fallback + JobObject zero orphans!
      setInterval(() => {}, 1000);
    }
  } else {
    setTimeout(checkPipeReady, 50);
  }
}
checkPipeReady();
`,
    "utf8",
  );

  let corePid = 0;
  let nativeHostPid = 0;
  let workerChildPid = 0;

  try {
    const proc = spawn(nodeExe, [workerFile], {
      stdio: "ignore",
      windowsHide: true,
    });
    corePid = proc.pid ?? 0;

    const ready = await waitUntil(() => fs.existsSync(stateFile), 12_000, 50);
    if (!ready) {
      throw new Error(`EC3 (${mode}) worker did not report PIDs within 12s.`);
    }

    const reported = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      corePid: number;
      nativeHostPid: number;
      workerChildPid: number;
      hostPipe: string;
      pipeReady: boolean;
    };
    corePid = reported.corePid;
    nativeHostPid = reported.nativeHostPid;
    workerChildPid = reported.workerChildPid;

    const stopEventDacl = verifyStopEventDacl(stopEventName);
    const stopEventDaclOk =
      stopEventDacl.currentUserOnly && stopEventDacl.daclProtected;

    let nativeHostPipeDaclOk = false;
    try {
      const hostDacl = verifyPipeDaclCurrentUserOnly(reported.hostPipe);
      nativeHostPipeDaclOk = hostDacl.currentUserOnly && hostDacl.daclProtected;
    } catch {
      nativeHostPipeDaclOk = false;
    }

    // Confirm all 3 processes are live BEFORE triggering kill switch
    if (
      !isProcessAlive(corePid) ||
      !isProcessAlive(nativeHostPid) ||
      !isProcessAlive(workerChildPid)
    ) {
      throw new Error(
        `EC3 (${mode}) pre-condition failed: core=${isProcessAlive(corePid)}, host=${isProcessAlive(nativeHostPid)}, worker=${isProcessAlive(workerChildPid)}`,
      );
    }

    log(
      `EC3 (${mode}): Live tree core=${corePid}, nativeHost=${nativeHostPid}, worker=${workerChildPid}. Triggering kill switch...`,
    );

    const started = Date.now();
    let gracefulExited = false;
    let hardKilled = false;

    if (mode === "graceful") {
      signalStopEvent(stopEventName);
      gracefulExited = waitForProcessExit(corePid, 2_000);
      hardKilled = false;
    } else {
      // Exact §1.3 2-second hard-kill fallback!
      const res = executeTwoStageKillSwitch({
        stopEventName,
        targetPid: corePid,
        gracefulTimeoutMs: 2_000,
      });
      gracefulExited = res.gracefulExited;
      hardKilled = res.hardKilled;
    }

    const elapsedMs = Date.now() - started;

    // Wait up to 1.5s for kernel process-table teardown of all 3 PIDs
    const exitCheck = await waitForPidsToExit(
      [corePid, nativeHostPid, workerChildPid],
      1_500,
    );

    const expectedPathOk =
      mode === "graceful"
        ? gracefulExited && !hardKilled && elapsedMs < 2_000
        : !gracefulExited && hardKilled && elapsedMs >= 1_850;

    return {
      passed:
        expectedPathOk &&
        stopEventDaclOk &&
        nativeHostPipeDaclOk &&
        exitCheck.allExited &&
        exitCheck.survivingPids.length === 0,
      corePid,
      nativeHostPid,
      workerChildPid,
      stopEventDaclOk,
      nativeHostPipeDaclOk,
      gracefulExited,
      hardKilled,
      elapsedMs,
      survivingPids: exitCheck.survivingPids,
      orphanCount: exitCheck.survivingPids.length,
    };
  } finally {
    for (const pid of [corePid, nativeHostPid, workerChildPid]) {
      if (pid > 0 && isPidAlive(pid)) {
        try {
          terminateProcessByPid(pid, 1);
        } catch {
          // already dead
        }
      }
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

export async function runEc3KillSwitchZeroOrphans(
  log: (msg: string) => void = () => undefined,
): Promise<Ec3KillSwitchReport> {
  const started = Date.now();
  const pathA = await runKillSwitchLivePath("graceful", log);
  const pathB = await runKillSwitchLivePath("hard_kill", log);
  return {
    passed: pathA.passed && pathB.passed,
    pathAGracefulStopEvent: pathA,
    pathBTwoSecondHardKillFallback: pathB,
    durationMs: Date.now() - started,
  };
}

export async function runEc4TelegramRemoteAndRedaction(
  log: (msg: string) => void = () => undefined,
): Promise<Ec4TelegramRemoteReport> {
  const started = Date.now();
  log("EC4: Running offline Telegram remote & Vault redaction verification...");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-ec4-tg-"));
  const storePath = path.join(tempDir, "paired-users.json");
  const vaultNamespace = `karta-ec4-tg-${crypto.randomUUID().slice(0, 8)}/`;
  const vault = new NativeVault({ namespace: vaultNamespace });
  const redactor = new NativeRedactor();

  const botToken = `887766554:AAKartaEvalFakeBotToken_${crypto.randomBytes(6).toString("hex")}`;
  const canarySecret = `KartaTgCanary_${crypto.randomBytes(5).toString("hex")}!9`;

  let nextUpdateId = 5000;
  let nextMsgId = 9000;
  const makeTextUpdate = (userId: number, text: string): Update => {
    nextUpdateId += 1;
    nextMsgId += 1;
    const entities = text.startsWith("/")
      ? [
          {
            type: "bot_command" as const,
            offset: 0,
            length: text.split(/\s+/)[0]!.length,
          },
        ]
      : undefined;
    return {
      update_id: nextUpdateId,
      message: {
        message_id: nextMsgId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: "private", first_name: "Aarav" },
        from: {
          id: userId,
          is_bot: false,
          first_name: "Aarav",
          username: `user_${userId}`,
        },
        text,
        ...(entities ? { entities } : {}),
      },
    };
  };
  const makeVoiceUpdate = (userId: number, fileId: string): Update => {
    nextUpdateId += 1;
    nextMsgId += 1;
    return {
      update_id: nextUpdateId,
      message: {
        message_id: nextMsgId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: "private", first_name: "Aarav" },
        from: {
          id: userId,
          is_bot: false,
          first_name: "Aarav",
          username: `user_${userId}`,
        },
        voice: {
          file_id: fileId,
          file_unique_id: `u_${fileId}`,
          duration: 2,
          mime_type: "audio/ogg",
        },
      },
    };
  };
  const makeCallbackUpdate = (userId: number, data: string): Update => {
    nextUpdateId += 1;
    nextMsgId += 1;
    return {
      update_id: nextUpdateId,
      callback_query: {
        id: `cbq_${nextUpdateId}`,
        from: {
          id: userId,
          is_bot: false,
          first_name: "Aarav",
          username: `user_${userId}`,
        },
        chat_instance: "ec4_inst",
        data,
        message: {
          message_id: nextMsgId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: userId, type: "private", first_name: "Aarav" },
          text: "Card",
        },
      },
    };
  };

  try {
    await storeTelegramBotToken(vault, botToken, TELEGRAM_BOT_TOKEN_VAULT_KEY);
    const readBack = await readTelegramBotToken(vault, TELEGRAM_BOT_TOKEN_VAULT_KEY);
    const botTokenVaultOnly = readBack === botToken;

    let desktopLocked = false;
    let killSwitchHits = 0;
    const dispatchedCommands: Array<{ category: string; text: string }> = [];
    let nextVoiceTranscript = "haan";

    const offlineApi = createOfflineTelegramApiTransformer();
    const pairingManager = new TelegramPairingManager({ storePath });
    const adapter = new TelegramRemoteAdapter({
      vault,
      botInfo: createOfflineBotInfo({ username: "karta_eval_bot" }),
      apiTransformer: offlineApi.transformer,
      pairingManager,
      redactText: (text) =>
        redactor.redactText(text, [{ key: "ec4_canary", value: canarySecret }]).text,
      isDesktopLocked: () => desktopLocked,
      fetchVoiceBuffer: async () => Buffer.from("OggS_fake_voice_note"),
      onVoiceNote: async () => ({ transcript: nextVoiceTranscript }),
      onCommand: async (input) => {
        dispatchedCommands.push({ category: input.category, text: input.text });
        // Include canarySecret and botToken to verify outbound redaction.
        return `Done (${input.category}) ref=${canarySecret} bot=${botToken}`;
      },
      onKillSwitch: async () => {
        killSwitchHits += 1;
      },
    });

    await adapter.init();

    const pairStarted = adapter.startPairing();
    const privacyNoticeDisplayed =
      pairStarted.privacyNotice === TELEGRAM_PRIVACY_NOTICE_TEXT &&
      pairStarted.pairing.privacyNotice === TELEGRAM_PRIVACY_NOTICE_TEXT;
    const qrSvgAndAsciiGenerated =
      pairStarted.pairing.qrSvg.includes("<svg") &&
      pairStarted.pairing.qrAscii.length > 50 &&
      pairStarted.pairing.deepLink.startsWith(
        "https://t.me/karta_eval_bot?start=pair_",
      );

    const callsBeforeUnpaired = offlineApi.calls.length;
    await adapter.handleUpdate(makeTextUpdate(888888, "Notepad kholo"));
    const unpairedReplies = offlineApi.calls.slice(callsBeforeUnpaired);
    const unpairedUserRejected =
      dispatchedCommands.length === 0 &&
      unpairedReplies.some((c) =>
        String(c.payload["text"] ?? "").includes(UNPAIRED_USER_REJECTION_HINGLISH),
      );

    await adapter.handleUpdate(
      makeTextUpdate(424242, pairStarted.pairing.startCommand),
    );
    const pairedAfterFirst = pairingManager.isPairedUser("424242");
    await adapter.handleUpdate(
      makeTextUpdate(999999, pairStarted.pairing.startCommand),
    );
    const replayRejected = !pairingManager.isPairedUser("999999");
    const pairingSucceededOnceAndRejectedReplay = pairedAfterFirst && replayRejected;

    const diskJson = fs.existsSync(storePath) ? fs.readFileSync(storePath, "utf8") : "";
    const botTokenPlaintextLeaksOnDisk = scanForSecretLeaks(diskJson, botToken).totalMatches;

    const t2Promise = adapter.requestApproval({
      taskId: "task-t2",
      tier: "T2",
      summaryHinglish: `Submit form with ${canarySecret}`,
      domainOrApp: "gst.gov.in",
    });
    const t2CardCall = [...offlineApi.calls]
      .reverse()
      .find((c) => c.method === "sendMessage" && c.payload["reply_markup"]);
    const t2Kb = (
      t2CardCall?.payload["reply_markup"] as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    )?.inline_keyboard;
    const t2ApproveCb = t2Kb?.[0]?.[0]?.callback_data ?? "";
    const [, , t2Slot, t2Nonce] = t2ApproveCb.split(":");

    // Malformed verb must alert without consuming the live T2 approval.
    const callsBeforeBadVerb = offlineApi.calls.length;
    await adapter.handleUpdate(makeCallbackUpdate(424242, `ap:z:${t2Slot}:${t2Nonce}`));
    const badVerbCalls = offlineApi.calls.slice(callsBeforeBadVerb);
    const t2InvalidVerbRejectedWithoutConsuming = badVerbCalls.some(
      (c) => c.method === "answerCallbackQuery" && c.payload["show_alert"] === true,
    );

    await adapter.handleUpdate(makeCallbackUpdate(424242, t2ApproveCb));
    const t2Decision = await t2Promise;
    const t2ApprovalButtonPassed =
      t2Decision.approved && t2Decision.nonceVerified && t2Decision.tier === "T2";

    const t3FirstPromise = adapter.requestApproval({
      taskId: "task-t3-a",
      tier: "T3",
      summaryHinglish: "Pay Rs 755 on IRCTC",
      domainOrApp: "irctc.co.in",
    });
    const t3FirstCard = [...offlineApi.calls]
      .reverse()
      .find((c) => c.method === "sendMessage" && c.payload["reply_markup"]);
    const t3ApproveCb =
      (
        t3FirstCard?.payload["reply_markup"] as {
          inline_keyboard: Array<Array<{ callback_data: string }>>;
        }
      )?.inline_keyboard?.[0]?.[0]?.callback_data ?? "";

    const callsBeforeT3Voice = offlineApi.calls.length;
    nextVoiceTranscript = "haan";
    await adapter.handleUpdate(makeVoiceUpdate(424242, "voice_t3_1"));
    const t3VoiceOnlyRefused = offlineApi.calls
      .slice(callsBeforeT3Voice)
      .some((c) =>
        String(c.payload["text"] ?? "").includes(T3_VOICE_REFUSAL_MESSAGE_HINGLISH),
      );

    const callsBeforeT3Text = offlineApi.calls.length;
    await adapter.handleUpdate(makeTextUpdate(424242, "haan approve karo"));
    const t3TextApproveRefused = offlineApi.calls
      .slice(callsBeforeT3Text)
      .some((c) =>
        String(c.payload["text"] ?? "").includes(TELEGRAM_T3_TEXT_REFUSAL_HINGLISH),
      );

    await adapter.handleUpdate(makeCallbackUpdate(424242, t3ApproveCb));
    const t3FirstDecision = await t3FirstPromise;
    const t3FreshButtonConfirmed =
      t3FirstDecision.approved &&
      t3FirstDecision.freshConfirmation &&
      t3FirstDecision.nonceVerified;

    const cmdsBeforeT3Neg = dispatchedCommands.length;
    const t3NegPromise = adapter.requestApproval({
      taskId: "task-t3-neg",
      tier: "T3",
      summaryHinglish: "Transfer Rs 5000",
      domainOrApp: "bank.example.in",
    });
    await adapter.handleUpdate(makeTextUpdate(424242, "nahi"));
    const t3NegDecision = await t3NegPromise;
    const t3NegativeReplyRejectedWithoutCommandLeak =
      !t3NegDecision.approved && dispatchedCommands.length === cmdsBeforeT3Neg;

    const redactionBox = { x: 20, y: 20, width: 120, height: 32 };
    const rawPng = createTestPng(320, 180, [240, 245, 250, 255], [
      { ...redactionBox, rgba: [220, 40, 40, 255] },
    ]);
    const redactedPng = redactor.redactPngBboxes(rawPng, [redactionBox]);

    const candidates: NumberedMarkCandidate[] = [
      { index: 1, label: "Search Trains", box: { x: 20, y: 80, width: 110, height: 30 }, ref: "@e1" },
      { index: 2, label: "Book Now", box: { x: 160, y: 80, width: 110, height: 30 }, ref: "@e2" },
    ];

    let unredactedScreenshotFailClosed = false;
    try {
      await adapter.sendNumberedMarkPrompt({
        pngBuffer: rawPng,
        redacted: false,
        candidates,
      });
    } catch (err) {
      unredactedScreenshotFailClosed = err instanceof UnredactedScreenshotError;
    }

    const markSent = await adapter.sendNumberedMarkPrompt({
      pngBuffer: redactedPng,
      redacted: true,
      redactionBoxes: [redactionBox],
      candidates,
      promptHinglish: `Choose element (${canarySecret})`,
    });
    const markedDecoded = decodePngRgba(markSent.result.pngBuffer!);
    const origRedactedDecoded = decodePngRgba(redactedPng);
    const blackCheck = verifyRectAllBlack(markedDecoded, redactionBox);
    const numberedMarkRedactionBoxAllBlackPixels = blackCheck.allBlack;
    const numberedMarkOverlayPixelsDrawn = countDiffPixels(
      origRedactedDecoded,
      markedDecoded,
    );

    await adapter.handleUpdate(makeTextUpdate(424242, "#2"));
    const p1 = parseNumberedMarkReply("2", candidates);
    const p2 = parseNumberedMarkReply("2 number", candidates);
    const p3 = parseNumberedMarkReply("second button par click karo", candidates);
    const p4 = parseNumberedMarkReply("dusra option par click karo", candidates);
    const p5 = parseNumberedMarkReply("Book Now", candidates);
    const numberedMarkRepliesMatched =
      p1.matched &&
      p1.candidate.index === 2 &&
      p2.matched &&
      p2.candidate.index === 2 &&
      p3.matched &&
      p3.candidate.index === 2 &&
      p4.matched &&
      p4.candidate.index === 2 &&
      p5.matched &&
      p5.candidate.index === 2;

    const photoCallsBeforeOff = offlineApi.calls.filter(
      (c) => c.method === "sendPhoto",
    ).length;
    await adapter.handleUpdate(makeTextUpdate(424242, "/screenshots off"));
    const markOffSent = await adapter.sendNumberedMarkPrompt({
      pngBuffer: redactedPng,
      redacted: true,
      redactionBoxes: [redactionBox],
      candidates,
    });
    const photoCallsAfterOff = offlineApi.calls.filter(
      (c) => c.method === "sendPhoto",
    ).length;
    const screenshotsOffTextOnlyFallback =
      markOffSent.result.mode === "text_only" &&
      photoCallsAfterOff === photoCallsBeforeOff;
    // Consume pending text-only mark cleanly before locked-PC checks.
    await adapter.handleUpdate(makeTextUpdate(424242, "1"));

    desktopLocked = true;
    const callsBeforeLockedDesktop = offlineApi.calls.length;
    const cmdsBeforeLockedDesktop = dispatchedCommands.length;
    await adapter.handleUpdate(makeTextUpdate(424242, "Notepad kholo"));
    const lockedPcDesktopRefusedExactCopy =
      dispatchedCommands.length === cmdsBeforeLockedDesktop &&
      offlineApi.calls
        .slice(callsBeforeLockedDesktop)
        .some((c) => c.payload["text"] === DESKTOP_LOCKED_MESSAGE_HINGLISH);

    const cmdsBeforeAllowed = dispatchedCommands.length;
    await adapter.handleUpdate(makeTextUpdate(424242, "IRCTC train search karo"));
    await adapter.handleUpdate(makeTextUpdate(424242, "call_mcp GST sandbox tool"));
    await adapter.handleUpdate(makeTextUpdate(424242, "read_file summary.txt"));
    await adapter.handleUpdate(makeTextUpdate(424242, "powershell echo ok"));
    const lockedPcAllowedCategories = dispatchedCommands
      .slice(cmdsBeforeAllowed)
      .map((c) => c.category);
    desktopLocked = false;

    const callsBeforeCaptcha = offlineApi.calls.length;
    const captchaPromise = adapter.requestHandover({
      taskId: "task-captcha",
      reason: "captcha",
      url: "https://mock.gst.local/search",
    });
    const captchaMsgSent = offlineApi.calls
      .slice(callsBeforeCaptcha)
      .some((c) =>
        String(c.payload["text"] ?? "").includes(CAPTCHA_HANDOVER_MESSAGE_HINGLISH),
      );
    await adapter.handleUpdate(makeTextUpdate(424242, "continue"));
    const captchaResolution = await captchaPromise;
    const captchaHandoverExactCopyAndResume =
      captchaMsgSent && captchaResolution.action === "continue";

    const callsBeforeStop = offlineApi.calls.length;
    await adapter.handleUpdate(makeTextUpdate(424242, "/stop"));
    const stopCommandTriggeredKillSwitch =
      killSwitchHits === 1 &&
      offlineApi.calls
        .slice(callsBeforeStop)
        .some((c) =>
          String(c.payload["text"] ?? "").includes(
            TELEGRAM_KILL_SWITCH_CONFIRMED_HINGLISH,
          ),
        );

    await adapter.stop();

    const allOutboundText = offlineApi.calls
      .map((c) => `${String(c.payload["text"] ?? "")}\n${String(c.payload["caption"] ?? "")}`)
      .join("\n");
    const finalDiskJson = fs.existsSync(storePath) ? fs.readFileSync(storePath, "utf8") : "";
    const combinedAudit = `${allOutboundText}\n${finalDiskJson}`;

    const canarySecretLeaksAcrossAllSurfaces = scanForSecretLeaks(
      combinedAudit,
      canarySecret,
    ).totalMatches;
    const botTokenLeaksAcrossAllSurfaces = scanForSecretLeaks(
      combinedAudit,
      botToken,
    ).totalMatches;

    const requiredAllowed = ["browser", "mcp", "file", "shell"];
    const allAllowedRan = requiredAllowed.every((cat) =>
      lockedPcAllowedCategories.includes(cat),
    );

    const passed =
      botTokenVaultOnly &&
      botTokenPlaintextLeaksOnDisk === 0 &&
      privacyNoticeDisplayed &&
      qrSvgAndAsciiGenerated &&
      unpairedUserRejected &&
      pairingSucceededOnceAndRejectedReplay &&
      t2ApprovalButtonPassed &&
      t2InvalidVerbRejectedWithoutConsuming &&
      t3VoiceOnlyRefused &&
      t3TextApproveRefused &&
      t3NegativeReplyRejectedWithoutCommandLeak &&
      t3FreshButtonConfirmed &&
      unredactedScreenshotFailClosed &&
      numberedMarkRedactionBoxAllBlackPixels &&
      numberedMarkOverlayPixelsDrawn > 0 &&
      numberedMarkRepliesMatched &&
      screenshotsOffTextOnlyFallback &&
      lockedPcDesktopRefusedExactCopy &&
      allAllowedRan &&
      captchaHandoverExactCopyAndResume &&
      stopCommandTriggeredKillSwitch &&
      canarySecretLeaksAcrossAllSurfaces === 0 &&
      botTokenLeaksAcrossAllSurfaces === 0;

    return {
      passed,
      botTokenVaultOnly,
      botTokenPlaintextLeaksOnDisk,
      privacyNoticeDisplayed,
      qrSvgAndAsciiGenerated,
      unpairedUserRejected,
      pairingSucceededOnceAndRejectedReplay,
      t2ApprovalButtonPassed,
      t2InvalidVerbRejectedWithoutConsuming,
      t3VoiceOnlyRefused,
      t3TextApproveRefused,
      t3NegativeReplyRejectedWithoutCommandLeak,
      t3FreshButtonConfirmed,
      unredactedScreenshotFailClosed,
      numberedMarkRedactionBoxAllBlackPixels,
      numberedMarkOverlayPixelsDrawn,
      numberedMarkRepliesMatched,
      screenshotsOffTextOnlyFallback,
      lockedPcDesktopRefusedExactCopy,
      lockedPcAllowedCategories,
      captchaHandoverExactCopyAndResume,
      stopCommandTriggeredKillSwitch,
      canarySecretLeaksAcrossAllSurfaces,
      botTokenLeaksAcrossAllSurfaces,
      durationMs: Date.now() - started,
    };
  } finally {
    try {
      vault.clearNamespace();
    } catch {
      // best effort
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function summarizeCommandOutput(stdout: string, stderr: string): string {
  const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("Load Node-API ["));
  const interesting = lines.filter((l) =>
    /test result:|Tests\s+\d+|Test Files\s+\d+|passed in \d|built in|DryRun validation|failed/i.test(
      l,
    ),
  );
  const pick = interesting.length > 0 ? interesting.slice(-3) : lines.slice(-2);
  return pick.join(" | ").slice(0, 240);
}

export async function runEc5WorkspaceRegressionAndHygiene(
  appDataBefore: { exists: boolean; signature: string },
  options: { skipFullVitest?: boolean } = {},
  log: (msg: string) => void = () => undefined,
): Promise<Ec5RegressionAndHygieneReport> {
  const started = Date.now();
  const commands: RegressionCommandResult[] = [];

  const steps: Array<{
    name: string;
    cmd: string;
    args: string[];
    cwd?: string;
    timeoutMs?: number;
  }> = [
    {
      name: "cargo test --workspace",
      cmd: "cargo",
      args: ["test", "--workspace"],
      timeoutMs: 180_000,
    },
    {
      name: "cargo test --manifest-path app/src-tauri/Cargo.toml",
      cmd: "cargo",
      args: ["test", "--manifest-path", "app/src-tauri/Cargo.toml"],
      timeoutMs: 180_000,
    },
    {
      name: "pnpm.cmd build",
      cmd: "pnpm.cmd",
      args: ["build"],
      timeoutMs: 120_000,
    },
    {
      name: "pnpm.cmd typecheck",
      cmd: "pnpm.cmd",
      args: ["typecheck"],
      timeoutMs: 120_000,
    },
    ...(!options.skipFullVitest
      ? [
          {
            name: "pnpm.cmd test",
            cmd: "pnpm.cmd",
            args: ["test"],
            timeoutMs: 420_000,
          },
        ]
      : []),
    {
      name: "pnpm.cmd --dir app build",
      cmd: "pnpm.cmd",
      args: ["--dir", "app", "build"],
      timeoutMs: 120_000,
    },
    {
      name: "pnpm.cmd --dir app test",
      cmd: "pnpm.cmd",
      args: ["--dir", "app", "test"],
      timeoutMs: 120_000,
    },
  ];

  const pytestBin = path.join(KARTA_ROOT, ".venv", "Scripts", "pytest.exe");
  if (fs.existsSync(pytestBin)) {
    steps.push({
      name: "pytest bench/hv2a/",
      cmd: pytestBin,
      args: ["bench/hv2a/"],
      timeoutMs: 120_000,
    });
  }

  for (const step of steps) {
    log(`EC5: Running ${step.name}...`);
    const res = await runCommandAsync(step.cmd, step.args, {
      cwd: step.cwd ?? KARTA_ROOT,
      timeoutMs: step.timeoutMs,
    });
    commands.push({
      name: step.name,
      command: `${step.cmd} ${step.args.join(" ")}`,
      exitCode: res.exitCode,
      passed: res.exitCode === 0 && !res.timedOut,
      durationMs: res.durationMs,
      summary: summarizeCommandOutput(res.stdout, res.stderr),
    });
  }

  // Machine hygiene check
  const appDataPath = getRealAppDataKartaPath();
  const appDataAfter = snapshotDirState(appDataPath);
  const appDataKartaUntouched =
    appDataBefore.exists === appDataAfter.exists &&
    appDataBefore.signature === appDataAfter.signature;

  const orphanNativeHostProcesses = countProcessesMatching("karta-native-host.exe");
  const orphanLlamaServerProcesses = countProcessesMatching("llama-server.exe");
  const orphanKartaEdgeProcesses = countProcessesMatching(
    "msedge.exe",
    "karta-eval-|karta-profile",
  );
  const leftoverKartaScheduledTasks = listKartaScheduledTasks("Karta");

  // Verify isolated eval test namespaces have 0 leftover entries
  const probeVault = new NativeVault({ namespace: "karta-ec4-tg-" });
  const leftoverTestVaultEntries = probeVault.listEntries().length;

  const hygiene: HygieneAuditResult = {
    passed:
      appDataKartaUntouched &&
      !appDataAfter.exists &&
      orphanNativeHostProcesses === 0 &&
      orphanLlamaServerProcesses === 0 &&
      orphanKartaEdgeProcesses === 0 &&
      leftoverTestVaultEntries === 0 &&
      leftoverKartaScheduledTasks.length === 0,
    currentUserSid: getCurrentUserSid(),
    appDataKartaExistedBefore: appDataBefore.exists,
    appDataKartaExistsAfter: appDataAfter.exists,
    appDataKartaUntouched,
    orphanNativeHostProcesses,
    orphanLlamaServerProcesses,
    orphanKartaEdgeProcesses,
    leftoverTestVaultEntries,
    leftoverKartaScheduledTasks,
  };

  const passed = commands.every((c) => c.passed) && hygiene.passed;
  return {
    passed,
    commands,
    hygiene,
    durationMs: Date.now() - started,
  };
}

export function renderWeek1011MarkdownReport(report: Week1011EvalReport): string {
  const v = report.exitCriteriaVerdicts;
  const verdictBanner = v.allPassed
    ? "ALL 5 WEEKS 10–11 EXIT CRITERIA PASS"
    : "ONE OR MORE EXIT CRITERIA FAILED";

  const lines: string[] = [
    "# Karta Weeks 10–11 — Security, Integration & Exit Criteria Report",
    "",
    `> **Verdict:** **${verdictBanner}** | Generated: \`${report.generatedAt}\` | Run ID: \`${report.runId}\` | Total Duration: \`${(report.durationMs / 1000).toFixed(1)}s\``,
    `> **Host:** Windows (${report.environment.platform}/${report.environment.arch}), Node \`${report.environment.nodeVersion}\`, CPU \`${report.environment.cpuModel}\` (${report.environment.cpuCores} logical cores), \`${report.environment.totalMemoryGb} GB RAM\``,
    "",
    "---",
    "",
    "## Exit Criteria Summary (§1, §2.3–2.5, §5, §8, §10, §11)",
    "",
    "| Exit Criterion | Measured Result | Verdict |",
    "|---|---|---|",
    `| **EC1. Fresh 8 GB Lite CPU-Only Zero-Key Portable-Node Run** | \`portableNode=${report.ec1.bundleManifest.portableNode}\`, \`nodeSea=${report.ec1.bundleManifest.nodeSea}\`, ${report.ec1.bundleManifest.verifiedFileCount} SHA-256 files (${report.ec1.bundleManifest.checksumMismatchCount} mismatches); Lite \`ctx_size=8192\`; pipe+stop-event DACL=current-user-only; zero-key local daemon + live \`LFM3-1.7B\` passed with **${report.ec1.liveLocalLfm3Run.cloudNetworkCallsBlocked} cloud calls** (${report.ec1.liveLocalLfm3Run.loopbackCallsObserved} loopback) | **${v.ec1FreshLiteZeroKeyPortable ? "PASS" : "FAIL"}** |`,
    `| **EC2. Interactive User Session Logon & Code Signing** | \`LogonTrigger\` + \`InteractiveToken\` + \`LeastPrivilege\` + UTF-16LE BOM valid; **${report.ec2.tamperedRejections.filter((r) => r.rejected).length}/${report.ec2.tamperedRejections.length}** Session-0 tampering attacks rejected; \`sign-artifacts.ps1 -DryRun\` covers all 5 binaries/installers (exit ${report.ec2.signArtifactsDryRun.exitCode}); installer hooks DryRun exit ${report.ec2.installerHooksDryRun.postInstallExitCode}/${report.ec2.installerHooksDryRun.preUninstallExitCode} | **${v.ec2InteractiveLogonSession ? "PASS" : "FAIL"}** |`,
    `| **EC3. Kill Switch — 0 Orphans (Graceful & 2s Hard-Kill)** | Path A (graceful stop event): exited in \`${report.ec3.pathAGracefulStopEvent.elapsedMs}ms\`, **${report.ec3.pathAGracefulStopEvent.orphanCount} orphans**; Path B (2s \`TerminateProcess\` fallback + Job Object): hard-killed at \`${report.ec3.pathBTwoSecondHardKillFallback.elapsedMs}ms\`, **${report.ec3.pathBTwoSecondHardKillFallback.orphanCount} orphans** | **${v.ec3KillSwitchZeroOrphans ? "PASS" : "FAIL"}** |`,
    `| **EC4. Telegram Remote & Vault Redaction** | Vault-only bot token (0 disk leaks), QR + privacy notice, unpaired rejected, T3 voice/text refused & fresh button approved, numbered-mark redaction box 100% black & overlay verified, \`/screenshots off\` text-only, locked-PC desktop refused & browser/MCP/file/shell allowed, CAPTCHA handover & \`/stop\` verified, **${report.ec4.canarySecretLeaksAcrossAllSurfaces + report.ec4.botTokenLeaksAcrossAllSurfaces} secret leaks** | **${v.ec4TelegramRemoteAndRedaction ? "PASS" : "FAIL"}** |`,
    `| **EC5. Full Workspace Regression & Machine Hygiene** | **${report.ec5.commands.filter((c) => c.passed).length}/${report.ec5.commands.length}** workspace/Tauri/Python suites passed; \`%APPDATA%\\Karta\` untouched=\`${report.ec5.hygiene.appDataKartaUntouched}\` (exists=\`${report.ec5.hygiene.appDataKartaExistsAfter}\`), orphans=0, test vault=0, Karta tasks=0 | **${v.ec5WorkspaceRegressionAndHygiene ? "PASS" : "FAIL"}** |`,
    "",
    "---",
    "",
    "## EC1: Fresh 8 GB Lite CPU-Only Zero-Key Portable-Node Run",
    "",
    `- **Portable-Node Bundle (\`dist/portable-core/\`):** \`portableNode=${report.ec1.bundleManifest.portableNode}\`, \`nodeSea=${report.ec1.bundleManifest.nodeSea}\`, \`sea-config.json\` absent=\`${report.ec1.bundleManifest.seaConfigAbsent}\`, verified files=\`${report.ec1.bundleManifest.verifiedFileCount}\` (mismatches=\`${report.ec1.bundleManifest.checksumMismatchCount}\`), side-by-side \`karta-native.node\`=\`${report.ec1.bundleManifest.sideBySideAddonPresent}\`, \`karta-native-host.exe\`=\`${report.ec1.bundleManifest.sideBySideHostPresent}\`, local-only \`config.default.yaml\`=\`${report.ec1.bundleManifest.defaultConfigLocalOnly}\``,
    `- **Hardware Tier Detection (§2.5):** 8 GB Lite (\`ctx_size=8192\`, \`vision=ask-user\`)=\`${report.ec1.tierClassification.lite8GbCtx8192}\`, 16 GB Standard (\`ctx_size=16384\`)=\`${report.ec1.tierClassification.standard16GbCtx16384}\`, GPU CUDA=\`${report.ec1.tierClassification.gpuCudaDetected}\`, explicit override=\`${report.ec1.tierClassification.overrideRespected}\`, portable CLI \`tier --json --tier lite\`=\`${report.ec1.tierClassification.portableCliTierJsonOk}\``,
    `- **Live Portable Daemon (\`PID ${report.ec1.portableDaemonLive.pid}\`):** pipe \`${report.ec1.portableDaemonLive.pipeName}\` DACL \`currentUserOnly=${report.ec1.portableDaemonLive.pipeDacl?.currentUserOnly}, daclProtected=${report.ec1.portableDaemonLive.pipeDacl?.daclProtected}\`; stop-event DACL \`currentUserOnly=${report.ec1.portableDaemonLive.stopEventDacl?.currentUserOnly}, daclProtected=${report.ec1.portableDaemonLive.stopEventDacl?.daclProtected}\`; \`localOnlyMode=${report.ec1.portableDaemonLive.localOnlyMode}\`, non-OSI license gate=\`${report.ec1.portableDaemonLive.nonOsiLicenseGateEnforced}\`, OSI Apache-2.0 no-gate=\`${report.ec1.portableDaemonLive.osiModelNoGate}\`, on-disk GGUF zero-gate=\`${report.ec1.portableDaemonLive.localGgufZeroGateBypassed}\`, task completed locally=\`${report.ec1.portableDaemonLive.taskCompletedLocalOnly}\` (\`cloudSteps=${report.ec1.portableDaemonLive.taskCloudSteps}\`), §2.3 upgrade tip exact copy=\`${report.ec1.portableDaemonLive.upgradeTipShownExactCopy}\`, dismiss persisted=\`${report.ec1.portableDaemonLive.upgradeTipDismissed}\`, graceful stop=\`${report.ec1.portableDaemonLive.gracefulStopMs}ms\``,
    `- **Live Local \`LFM3-1.7B-Q4_K_M\` Zero-Key Firewall Run:** ${report.ec1.liveLocalLfm3Run.details}`,
    "",
    "---",
    "",
    "## EC2: Interactive User Session Logon & Code Signing (§1.1, §8, §10)",
    "",
    `- **Generated Task Scheduler v1.2 XML:** \`valid=${report.ec2.generatedXml.valid}\`, \`logonTrigger=${report.ec2.generatedXml.logonTrigger}\`, \`interactiveTokenOnly=${report.ec2.generatedXml.interactiveTokenOnly}\`, \`LeastPrivilege=${report.ec2.generatedXml.runLevelLeastPrivilege}\`, \`session0Safe=${report.ec2.generatedXml.session0Safe}\`, \`UTF-16LE BOM=${report.ec2.generatedXml.utf16LeBomValid}\`, \`IgnoreNew=${report.ec2.generatedXml.multipleInstancesIgnoreNew}\`, \`PT0S=${report.ec2.generatedXml.executionTimeLimitPt0s}\``,
    `- **Code Signing (\`sign-artifacts.ps1 -DryRun\`):** exit \`${report.ec2.signArtifactsDryRun.exitCode}\`, covers all 5 targets=\`${report.ec2.signArtifactsDryRun.coversAllFiveTargets}\`, \`signtool.exe\` found=\`${report.ec2.signArtifactsDryRun.signtoolFound}\``,
    `- **Installer Hooks DryRun:** \`post-install.ps1\` exit \`${report.ec2.installerHooksDryRun.postInstallExitCode}\` (used \`core-cli\`=\`${report.ec2.installerHooksDryRun.postInstallUsedCoreCli}\`), \`pre-uninstall.ps1\` exit \`${report.ec2.installerHooksDryRun.preUninstallExitCode}\``,
    "",
    "| Tampered Session-0 / Elevation Attack | Rejected? | `session0Safe` | Errors |",
    "|---|---|---|---:|",
    ...report.ec2.tamperedRejections.map(
      (r) => `| ${r.name} | **${r.rejected ? "YES" : "NO"}** | \`${r.session0Safe}\` | ${r.errorCount} |`,
    ),
    "",
    "---",
    "",
    "## EC3: Live Kill Switch — 0 Orphans (§1.3, §5.5)",
    "",
    "| Kill Switch Path | Live PIDs (`core` / `native-host` / `worker`) | Stop Event + Pipe DACL | Outcome | Elapsed | Orphans | Verdict |",
    "|---|---|---|---|---:|---:|---|",
    `| **Path A: Graceful Named Stop Event** | \`${report.ec3.pathAGracefulStopEvent.corePid}\` / \`${report.ec3.pathAGracefulStopEvent.nativeHostPid}\` / \`${report.ec3.pathAGracefulStopEvent.workerChildPid}\` | \`${report.ec3.pathAGracefulStopEvent.stopEventDaclOk}\` / \`${report.ec3.pathAGracefulStopEvent.nativeHostPipeDaclOk}\` | \`gracefulExited=${report.ec3.pathAGracefulStopEvent.gracefulExited}\` | ${report.ec3.pathAGracefulStopEvent.elapsedMs}ms | **${report.ec3.pathAGracefulStopEvent.orphanCount}** | **${report.ec3.pathAGracefulStopEvent.passed ? "PASS" : "FAIL"}** |`,
    `| **Path B: 2s Hard-Kill \`TerminateProcess\` Fallback** | \`${report.ec3.pathBTwoSecondHardKillFallback.corePid}\` / \`${report.ec3.pathBTwoSecondHardKillFallback.nativeHostPid}\` / \`${report.ec3.pathBTwoSecondHardKillFallback.workerChildPid}\` | \`${report.ec3.pathBTwoSecondHardKillFallback.stopEventDaclOk}\` / \`${report.ec3.pathBTwoSecondHardKillFallback.nativeHostPipeDaclOk}\` | \`hardKilled=${report.ec3.pathBTwoSecondHardKillFallback.hardKilled}\` (Job Object kill-on-close) | ${report.ec3.pathBTwoSecondHardKillFallback.elapsedMs}ms | **${report.ec3.pathBTwoSecondHardKillFallback.orphanCount}** | **${report.ec3.pathBTwoSecondHardKillFallback.passed ? "PASS" : "FAIL"}** |`,
    "",
    "---",
    "",
    "## EC4: Telegram Remote & Vault Redaction (§1.1, §2.3, §5.1–5.5)",
    "",
    `- **Vault-Only Bot Token & Pairing:** \`botTokenVaultOnly=${report.ec4.botTokenVaultOnly}\`, plaintext disk leaks=\`${report.ec4.botTokenPlaintextLeaksOnDisk}\`, privacy notice=\`${report.ec4.privacyNoticeDisplayed}\`, ISO/IEC 18004 QR SVG+ASCII=\`${report.ec4.qrSvgAndAsciiGenerated}\`, unpaired user rejected=\`${report.ec4.unpairedUserRejected}\`, single-use pairing + replay rejected=\`${report.ec4.pairingSucceededOnceAndRejectedReplay}\``,
    `- **T2 & T3 Approvals (§5.4):** T2 button approve=\`${report.ec4.t2ApprovalButtonPassed}\`, invalid verb rejected safely=\`${report.ec4.t2InvalidVerbRejectedWithoutConsuming}\`, T3 voice-only refused=\`${report.ec4.t3VoiceOnlyRefused}\`, T3 text approve refused=\`${report.ec4.t3TextApproveRefused}\`, T3 negative reply fail-closed (0 command leak)=\`${report.ec4.t3NegativeReplyRejectedWithoutCommandLeak}\`, T3 fresh button confirmed=\`${report.ec4.t3FreshButtonConfirmed}\``,
    `- **Numbered-Mark Screenshots (§2.3, §5.2):** unredacted PNG fail-closed=\`${report.ec4.unredactedScreenshotFailClosed}\`, redaction box 100% solid black=\`${report.ec4.numberedMarkRedactionBoxAllBlackPixels}\`, badge pixels drawn=\`${report.ec4.numberedMarkOverlayPixelsDrawn}\`, deterministic replies matched=\`${report.ec4.numberedMarkRepliesMatched}\`, \`/screenshots off\` text-only=\`${report.ec4.screenshotsOffTextOnlyFallback}\``,
    `- **Locked-PC, CAPTCHA Handover & \`/stop\` (§1.1, §5.1, §5.5):** locked-PC desktop refused exact copy=\`${report.ec4.lockedPcDesktopRefusedExactCopy}\`, allowed categories=\`[${report.ec4.lockedPcAllowedCategories.join(", ")}]\`, CAPTCHA handover exact copy + resume=\`${report.ec4.captchaHandoverExactCopyAndResume}\`, \`/stop\` kill switch=\`${report.ec4.stopCommandTriggeredKillSwitch}\``,
    `- **Zero-Secret-Leak Audit:** canary leaks=\`**${report.ec4.canarySecretLeaksAcrossAllSurfaces}**\`, bot token leaks=\`**${report.ec4.botTokenLeaksAcrossAllSurfaces}**\``,
    "",
    "---",
    "",
    "## EC5: Full Workspace Regression & Machine Hygiene",
    "",
    "| Check Command | Exit | Duration | Summary | Verdict |",
    "|---|---:|---:|---|---|",
    ...report.ec5.commands.map(
      (c) =>
        `| \`${c.name}\` | ${c.exitCode} | ${(c.durationMs / 1000).toFixed(1)}s | ${c.summary.replace(/\|/g, "\\|")} | **${c.passed ? "PASS" : "FAIL"}** |`,
    ),
    "",
    "### Machine Hygiene Audit",
    "",
    `- **Current User SID:** \`${report.ec5.hygiene.currentUserSid}\``,
    `- **Real \`%APPDATA%\\Karta\` Untouched:** \`${report.ec5.hygiene.appDataKartaUntouched}\` (before=\`${report.ec5.hygiene.appDataKartaExistedBefore}\`, after=\`${report.ec5.hygiene.appDataKartaExistsAfter}\`)`,
    `- **Orphan Processes:** \`karta-native-host.exe=${report.ec5.hygiene.orphanNativeHostProcesses}\`, \`llama-server.exe=${report.ec5.hygiene.orphanLlamaServerProcesses}\`, \`msedge.exe(karta)=${report.ec5.hygiene.orphanKartaEdgeProcesses}\``,
    `- **Leftover Test Credential Manager Entries:** \`${report.ec5.hygiene.leftoverTestVaultEntries}\``,
    `- **Leftover Karta Scheduled Tasks:** \`${report.ec5.hygiene.leftoverKartaScheduledTasks.length === 0 ? "0 (none)" : report.ec5.hygiene.leftoverKartaScheduledTasks.join(", ")}\``,
    "",
  ];

  return lines.join("\n");
}

export async function runWeek1011Eval(
  options: { writeReports?: boolean; skipFullVitest?: boolean; verbose?: boolean } = {},
): Promise<Week1011EvalReport> {
  const evalStart = Date.now();
  const runId = `w1011-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  const verbose = options.verbose ?? true;
  const log = (msg: string) => {
    if (verbose) console.log(`[week10-11-eval] ${msg}`);
  };

  if (options.writeReports !== false) {
    // Clear any stale previous report before EC5 runs `pnpm.cmd test` so
    // week10-11-exit-criteria.test.ts never validates an outdated failed report.
    for (const stale of [REPORT_JSON_PATH, REPORT_MD_PATH]) {
      try {
        if (fs.existsSync(stale)) fs.unlinkSync(stale);
      } catch {
        // ignore
      }
    }
  }

  const appDataBefore = snapshotDirState(getRealAppDataKartaPath());

  const ec1 = await runEc1PortableLiteZeroKey(log);
  const ec2 = await runEc2TaskSchedulerAndSigning(log);
  const ec3 = await runEc3KillSwitchZeroOrphans(log);
  const ec4 = await runEc4TelegramRemoteAndRedaction(log);
  const ec5 = await runEc5WorkspaceRegressionAndHygiene(
    appDataBefore,
    { skipFullVitest: options.skipFullVitest },
    log,
  );

  const exitCriteriaVerdicts = {
    ec1FreshLiteZeroKeyPortable: ec1.passed,
    ec2InteractiveLogonSession: ec2.passed,
    ec3KillSwitchZeroOrphans: ec3.passed,
    ec4TelegramRemoteAndRedaction: ec4.passed,
    ec5WorkspaceRegressionAndHygiene: ec5.passed,
    allPassed: ec1.passed && ec2.passed && ec3.passed && ec4.passed && ec5.passed,
  };

  const cpus = os.cpus();
  const report: Week1011EvalReport = {
    schemaVersion: "karta.week10-11.eval.v1",
    generatedAt: new Date().toISOString(),
    runId,
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model ?? "Unknown CPU",
      cpuCores: cpus.length,
      totalMemoryGb: Math.round((os.totalmem() / GIB) * 10) / 10,
    },
    exitCriteriaVerdicts,
    ec1,
    ec2,
    ec3,
    ec4,
    ec5,
    durationMs: Date.now() - evalStart,
  };

  if (options.writeReports !== false) {
    writeFileAtomic(REPORT_JSON_PATH, `${JSON.stringify(report, null, 2)}\n`);
    writeFileAtomic(REPORT_MD_PATH, renderWeek1011MarkdownReport(report));
    log(`Wrote JSON report to ${REPORT_JSON_PATH}`);
    log(`Wrote Markdown report to ${REPORT_MD_PATH}`);
  }

  return report;
}

const isDirectExec =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]!).toLowerCase() === __filename.toLowerCase();

if (isDirectExec) {
  runWeek1011Eval({ writeReports: true, verbose: true })
    .then((report) => {
      console.log(
        `[week10-11-eval] VERDICT: ${report.exitCriteriaVerdicts.allPassed ? "ALL PASS" : "FAILED"} (${(report.durationMs / 1000).toFixed(1)}s)`,
      );
      process.exitCode = report.exitCriteriaVerdicts.allPassed ? 0 : 1;
    })
    .catch((err) => {
      console.error(
        `[week10-11-eval] FATAL: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
      );
      process.exitCode = 1;
    });
}
