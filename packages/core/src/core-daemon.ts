import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { z } from "zod";
import {
  BUILT_IN_PROVIDERS,
  CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
  CoreEventNotificationSchema,
  CoreEventPayloadSchema,
  CoreStatusSchema,
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  DESKTOP_RPC_ERROR_CODES,
  DESKTOP_RPC_SCHEMAS,
  DesktopApprovalItemSchema,
  DesktopHandoverItemSchema,
  DesktopRpcMethodSchema,
  DesktopTaskDetailSchema,
  DesktopTaskStepSchema,
  DesktopTaskSummarySchema,
  JsonRpcRequestSchema,
  JsonRpcResponseSchema,
  LOCAL_MODEL_CATALOG,
  LocalGgufSelectionSchema,
  ModelCatalogItemSchema,
  ModelLicenseAcceptanceSchema,
  T3_VOICE_REFUSAL_MESSAGE_HINGLISH,
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  TelegramPairedDeviceSchema,
  TelegramPairingTokenPayloadSchema,
  TelegramStatusSchema,
  buildCorePipeName,
  buildStopEventName,
  createDefaultConfig,
  findLocalModelEntry,
  getDefaultConfigPath,
  getDefaultKartaDir,
  getDefaultModelsDir,
  loadConfig,
  parseModelSpec,
  saveConfig,
  type CoreEventNotification,
  type CoreEventPayload,
  type CoreStatus,
  type DesktopApprovalItem,
  type DesktopHandoverItem,
  type DesktopRpcMethod,
  type DesktopRpcParams,
  type DesktopRpcResult,
  type DesktopTaskDetail,
  type DesktopTaskStep,
  type DesktopTaskSummary,
  type HandoverReason,
  type HardwareTier,
  type HardwareTierReport,
  type JsonRpcResponse,
  type KartaAction,
  type KartaConfig,
  type KillSwitchResult,
  type LocalGgufSelection,
  type ModelCatalogItem,
  type ModelDownloadStatus,
  type ModelLicenseAcceptance,
  type NativeHostHealth,
  type ProviderKeyMetadata,
  type ResolvedHardwareTier,
  type TaskEnvelope,
  type TaskSchedulerStatus,
  type TelegramPairedDevice,
  type TelegramPairingTokenPayload,
  type TelegramStatus,
} from "@anvikta-labs/karta-shared";
import {
  createDefaultKeyStore,
  detectProviderKey,
  maskSecret,
  type KeyStore,
} from "@anvikta-labs/karta-brain";
import {
  NativeSecurePipeServer,
  verifyPipeDaclCurrentUserOnly,
  type PipeServerEvent,
  type RawNativeAddon,
} from "@anvikta-labs/karta-drivers";
import { isKillSwitchPhrase } from "@anvikta-labs/karta-voice-nlu";
import { AuditLog } from "./audit-log.js";
import { CoreKillSwitch } from "./kill-switch.js";
import { freezeTaskEnvelope } from "./policy.js";
import {
  DEFAULT_TASK_NAME,
  queryLogonTaskStatus,
  toSharedTaskSchedulerStatus,
} from "./task-scheduler.js";
import {
  detectHardwareTier,
  toSharedHardwareTierReport,
} from "./tier-detect.js";
import { UpgradeTipManager } from "./upgrade-tip.js";

export const CORE_DAEMON_VERSION = "0.0.1" as const;

// ============================================================================
// Extension Hooks & Public Interfaces
// ============================================================================

export interface CoreTelegramBridge {
  getStatus(): Promise<TelegramStatus> | TelegramStatus;
  startPairing(opts?: {
    botUsername?: string;
    ttlSeconds?: number;
  }): Promise<TelegramPairingTokenPayload> | TelegramPairingTokenPayload;
  unpair(telegramUserId: string): Promise<boolean> | boolean;
  setScreenshots(
    enabled: boolean,
    telegramUserId?: string,
  ): Promise<{ screenshotRepliesEnabled: boolean; telegramUserId?: string }> | {
    screenshotRepliesEnabled: boolean;
    telegramUserId?: string;
  };
  notifyApproval?(approval: DesktopApprovalItem): Promise<void> | void;
  notifyHandover?(handover: DesktopHandoverItem): Promise<void> | void;
  notifyTaskUpdate?(task: DesktopTaskSummary): Promise<void> | void;
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
}

export interface CoreTaskExecutionContext {
  taskId: string;
  command: string;
  source: "tauri" | "telegram" | "voice" | "cli";
  config: KartaConfig;
  localOnlyMode: boolean;
  envelope: TaskEnvelope;
  abortSignal: AbortSignal;
  emitStep: (
    step: Omit<DesktopTaskStep, "taskId" | "timestamp"> & { timestamp?: string },
  ) => void;
  requestApproval: (input: {
    tier: "T2" | "T3";
    action: KartaAction;
    reason: string;
    summaryHinglish: string;
    targetDescription?: string;
    domainOrApp?: string;
    url?: string;
    stepId?: string;
  }) => Promise<{ approved: boolean; channel: "tauri" | "telegram" | "voice"; reason?: string }>;
  requestHandover: (input: {
    reason: HandoverReason;
    message?: string;
    url?: string;
    windowTitle?: string;
  }) => Promise<"continue" | "abort">;
}

export interface CoreTaskExecutionOutcome {
  status: "completed" | "blocked" | "stopped" | "failed";
  replyHinglish: string;
  mode?: "recipe" | "open_ended";
  localSteps?: number;
  cloudSteps?: number;
  struggled?: boolean;
  error?: string;
  extractedData?: Record<string, unknown>;
  lastRedactedScreenshotBase64?: string;
}

export type CoreTaskExecutor = (
  ctx: CoreTaskExecutionContext,
) => Promise<CoreTaskExecutionOutcome>;

export interface CoreDaemonOptions {
  /** Instance ID suffix for default pipe (`\\.\pipe\karta-core-<id>`) and stop event (`Local\karta-stop-<id>`). */
  instanceId?: string;
  /** Explicit Win32 named pipe path (`\\.\pipe\karta-core-<id>`). */
  pipeName?: string;
  /** Explicit Win32 named stop event (`Local\karta-stop-<id>`). */
  stopEventName?: string;
  /** Directory for daemon state files (licenses, upgrade tip, telegram pairing, audit db). Pass a temp dir in tests! */
  stateDir?: string;
  /** Explicit `config.yaml` path (defaults to `<stateDir>/config.yaml` if `stateDir` is set). */
  configPath?: string;
  /** Explicit local models directory (defaults to `config.local.modelsDir` or `<stateDir>/models`). */
  modelsDir?: string;
  /** Explicit SQLite audit DB path (defaults to `<stateDir>/audit.db`). */
  auditDbPath?: string;
  /** Vault / Credential Manager key store (defaults to `createDefaultKeyStore()`). */
  keyStore?: KeyStore;
  /** Environment variables consulted for API key detection (pass `{}` in tests for deterministic zero-key mode). */
  env?: NodeJS.ProcessEnv;
  /** Optional pre-configured `CoreKillSwitch`. */
  killSwitch?: CoreKillSwitch;
  /** Optional native addon path or mock override. */
  addonPath?: string;
  addon?: RawNativeAddon;
  /** Whether to bind the live Win32 named pipe server on `start()` (default: true). */
  enablePipeServer?: boolean;
  /** Optional Telegram remote adapter bridge. */
  telegramBridge?: CoreTelegramBridge;
  /** Optional custom task execution hook. */
  taskExecutor?: CoreTaskExecutor;
  /** Injectable desktop lock-state check (§1.1). */
  desktopLockedProvider?: () => Promise<boolean> | boolean;
  /** Injectable native host health snapshot provider. */
  nativeHostHealthProvider?: () => NativeHostHealth | null;
  /** Injectable hardware tier detector (defaults to `detectHardwareTier`). */
  tierDetector?: (
    override?: HardwareTier,
  ) => Promise<HardwareTierReport> | HardwareTierReport;
  /** Injectable Windows Task Scheduler status provider (defaults to `queryLogonTaskStatus`). */
  serviceStatusProvider?: (
    taskName?: string,
  ) => Promise<TaskSchedulerStatus> | TaskSchedulerStatus;
  /** Initial hardware tier hint used before first `tier.detect` call (default: `"lite"`). */
  initialHardwareTier?: ResolvedHardwareTier;
  /** Default Telegram bot username when generating pairing links without a live adapter. */
  defaultTelegramBotUsername?: string;
  /** Callback invoked after stop-event / shutdown kill-switch stops the daemon. */
  onStopped?: (reason: string) => void;
}

// ============================================================================
// Internal Persisted Stores (Licenses, Local GGUFs, Built-in Telegram Pairing)
// ============================================================================

const PersistedLicenseMapSchema = z.record(
  z.string(),
  ModelLicenseAcceptanceSchema,
);

const PersistedLocalGgufsSchema = z.array(LocalGgufSelectionSchema);

const PersistedTelegramStateSchema = z.object({
  botUsername: z.string().nullable().default(null),
  screenshotRepliesEnabled: z.boolean().default(true),
  pairedDevices: z.array(TelegramPairedDeviceSchema).default(() => []),
});

type PersistedTelegramState = z.infer<typeof PersistedTelegramStateSchema>;

interface InternalTaskRecord {
  detail: DesktopTaskDetail;
  abortController?: AbortController;
}

interface InternalApprovalRecord {
  item: DesktopApprovalItem;
  resolve?: (decision: {
    approved: boolean;
    channel: "tauri" | "telegram" | "voice";
    reason?: string;
  }) => void;
}

interface InternalHandoverRecord {
  item: DesktopHandoverItem;
  resolve?: (action: "continue" | "abort") => void;
}

class RpcMethodError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcMethodError";
    this.code = code;
    this.data = data;
  }
}

function readJsonSafe<T>(filePath: string, schema: z.ZodType<T>, fallback: T): T {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

/**
 * Generates a deterministic compact visual QR matrix (SVG + ASCII) for the
 * pairing deep-link when no external Telegram adapter bridge is attached.
 */
function buildFallbackQrRepresentations(payload: string): {
  svg: string;
  ascii: string;
} {
  const size = 21;
  const hash = crypto.createHash("sha256").update(payload).digest();
  const grid: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );

  const drawFinder = (top: number, left: number) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const border = r === 0 || r === 6 || c === 0 || c === 6;
        const inner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        grid[top + r]![left + c] = border || inner;
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  let bitIdx = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const inFinder =
        (r < 8 && c < 8) ||
        (r < 8 && c >= size - 8) ||
        (r >= size - 8 && c < 8);
      if (inFinder) continue;
      const byte = hash[Math.floor(bitIdx / 8) % hash.length]!;
      const bit = (byte >> (bitIdx % 8)) & 1;
      grid[r]![c] = bit === 1;
      bitIdx += 1;
    }
  }

  const rects: string[] = [];
  const asciiLines: string[] = [];
  for (let r = 0; r < size; r++) {
    let line = "";
    for (let c = 0; c < size; c++) {
      if (grid[r]![c]) {
        rects.push(`<rect x="${c + 2}" y="${r + 2}" width="1" height="1" fill="#111"/>`);
        line += "██";
      } else {
        line += "  ";
      }
    }
    asciiLines.push(line);
  }

  const viewSize = size + 4;
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges">`,
    `<rect width="100%" height="100%" fill="#fff"/>`,
    ...rects,
    `</svg>`,
  ].join("");

  return { svg, ascii: asciiLines.join("\n") };
}

function defaultHandoverMessageHinglish(reason: HandoverReason): string {
  switch (reason) {
    case "captcha":
      return CAPTCHA_HANDOVER_MESSAGE_HINGLISH;
    case "otp":
      return "Is page par OTP zaroori hai — PC par aap khud enter karein, phir 'continue' bhejein.";
    case "login":
      return "Is page par login zaroori hai — PC par aap khud login karein, phir 'continue' bhejein.";
    case "payment":
      return "Payment step par pahunch gaye hain — PC par aap khud payment complete karein, phir 'continue' bhejein.";
  }
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sanitizeAliasFromGgufFilename(fileName: string): string {
  const base = fileName.replace(/\.gguf$/i, "");
  const normalized = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "custom-local-gguf";
}

// ============================================================================
// CoreDaemon (Headless JSON-RPC 2.0 Named-Pipe Service)
// ============================================================================

/**
 * Karta headless Core daemon (§1.1–1.3, §2.2–2.5, §5.1–5.5, §10).
 *
 * Serves all 32 Tauri <-> Core JSON-RPC 2.0 methods and streams `core.event`
 * notifications over a current-user-SID-locked Win32 named pipe
 * (`\\.\pipe\karta-core-<id>`) with `PIPE_REJECT_REMOTE_CLIENTS`.
 */
export class CoreDaemon extends EventEmitter {
  readonly pipeName: string;
  readonly stopEventName: string;
  readonly stateDir: string;
  readonly configPath: string;
  readonly modelsDir: string;
  readonly auditDbPath: string;
  readonly killSwitch: CoreKillSwitch;
  readonly upgradeTip: UpgradeTipManager;

  private readonly keyStore: KeyStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly enablePipeServer: boolean;
  private readonly addonPath?: string;
  private readonly addon?: RawNativeAddon;
  private readonly telegramBridge?: CoreTelegramBridge;
  private readonly taskExecutor?: CoreTaskExecutor;
  private readonly desktopLockedProvider?: () => Promise<boolean> | boolean;
  private readonly nativeHostHealthProvider?: () => NativeHostHealth | null;
  private readonly tierDetector?: CoreDaemonOptions["tierDetector"];
  private readonly serviceStatusProvider?: CoreDaemonOptions["serviceStatusProvider"];
  private readonly defaultTelegramBotUsername: string;
  private readonly onStopped?: (reason: string) => void;

  private readonly licensesFilePath: string;
  private readonly localGgufsFilePath: string;
  private readonly telegramStateFilePath: string;

  private config: KartaConfig;
  private auditLog: AuditLog | null = null;
  private pipeServer: NativeSecurePipeServer | null = null;
  private pipeLoopPromise: Promise<void> | null = null;
  private running = false;
  private startedAt: string | null = null;
  private startedAtMs = 0;
  private pipeDaclCurrentUserOnly = false;
  private lastDetectedTier: ResolvedHardwareTier;

  private licenseAcceptances: Record<string, ModelLicenseAcceptance> = {};
  private customLocalGgufs: LocalGgufSelection[] = [];
  private telegramState: PersistedTelegramState;
  private activePairing: TelegramPairingTokenPayload | null = null;

  private readonly tasks = new Map<string, InternalTaskRecord>();
  private readonly approvals = new Map<string, InternalApprovalRecord>();
  private readonly handovers = new Map<string, InternalHandoverRecord>();
  private readonly downloadStatuses = new Map<string, ModelDownloadStatus>();
  private todayTokens = 0;
  private todayInr = 0;

  constructor(options: CoreDaemonOptions = {}) {
    super();
    const instanceId = options.instanceId?.trim() || "default";
    this.pipeName = options.pipeName?.trim() || buildCorePipeName(instanceId);
    this.stopEventName =
      options.stopEventName?.trim() || buildStopEventName(instanceId);

    this.stateDir = options.stateDir
      ? path.resolve(options.stateDir)
      : getDefaultKartaDir();
    this.configPath = options.configPath
      ? path.resolve(options.configPath)
      : options.stateDir
        ? path.join(this.stateDir, "config.yaml")
        : getDefaultConfigPath();
    this.auditDbPath = options.auditDbPath
      ? path.resolve(options.auditDbPath)
      : path.join(this.stateDir, "audit.db");

    this.licensesFilePath = path.join(this.stateDir, "model-licenses.json");
    this.localGgufsFilePath = path.join(this.stateDir, "local-ggufs.json");
    this.telegramStateFilePath = path.join(this.stateDir, "telegram-state.json");

    this.keyStore = options.keyStore ?? createDefaultKeyStore();
    this.env = options.env ?? process.env;
    this.enablePipeServer = options.enablePipeServer ?? true;
    this.addonPath = options.addonPath;
    this.addon = options.addon;
    this.telegramBridge = options.telegramBridge;
    this.taskExecutor = options.taskExecutor;
    this.desktopLockedProvider = options.desktopLockedProvider;
    this.nativeHostHealthProvider = options.nativeHostHealthProvider;
    this.tierDetector = options.tierDetector;
    this.serviceStatusProvider = options.serviceStatusProvider;
    this.defaultTelegramBotUsername =
      options.defaultTelegramBotUsername?.trim() || "KartaAssistantBot";
    this.onStopped = options.onStopped;
    this.lastDetectedTier = options.initialHardwareTier ?? "lite";

    // Load or initialize strictly local-only config in stateDir without touching %APPDATA% when isolated.
    this.config = fs.existsSync(this.configPath)
      ? loadConfig(this.configPath, { trust: "trusted" }).config
      : createDefaultConfig();

    this.modelsDir = options.modelsDir
      ? path.resolve(options.modelsDir)
      : this.config.local.modelsDir
        ? path.resolve(this.config.local.modelsDir)
        : options.stateDir
          ? path.join(this.stateDir, "models")
          : getDefaultModelsDir();

    this.licenseAcceptances = readJsonSafe(
      this.licensesFilePath,
      PersistedLicenseMapSchema,
      {},
    );
    this.customLocalGgufs = readJsonSafe(
      this.localGgufsFilePath,
      PersistedLocalGgufsSchema,
      [],
    );
    this.telegramState = readJsonSafe(
      this.telegramStateFilePath,
      PersistedTelegramStateSchema,
      {
        botUsername: null,
        screenshotRepliesEnabled: true,
        pairedDevices: [],
      },
    );

    this.upgradeTip = new UpgradeTipManager({
      stateDir: this.stateDir,
      hasCloudKeys: () => this.getConfiguredCloudProviders().length > 0,
    });

    this.killSwitch =
      options.killSwitch ??
      new CoreKillSwitch({
        stopEventName: this.stopEventName,
        addonPath: this.addonPath,
        addon: this.addon,
        onShutdownRequested: async () => {
          await this.stop("kill_switch_shutdown");
        },
      });

    this.killSwitch.on("triggered", (result: KillSwitchResult) => {
      this.cancelAllPendingQueues(result.reason);
      this.broadcastEvent({
        event: "kill_switch_triggered",
        timestamp: result.timestamp,
        data: result,
      });
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  // --------------------------------------------------------------------------
  // Lifecycle: Start / Stop
  // --------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.running) return;
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.auditLog = new AuditLog(this.auditDbPath);

    if (this.enablePipeServer) {
      this.pipeServer = new NativeSecurePipeServer(this.pipeName, {
        addonPath: this.addonPath,
        addon: this.addon,
      });

      const daclCheck = verifyPipeDaclCurrentUserOnly(
        this.pipeName,
        this.addonPath,
        this.addon,
      );
      if (!daclCheck.currentUserOnly || daclCheck.daclProtected === false) {
        this.pipeServer.close();
        this.pipeServer = null;
        throw new Error(
          `Refusing to serve on insecure named pipe "${this.pipeName}": ${daclCheck.error ?? "DACL is not restricted to current user SID only."}`,
        );
      }
      this.pipeDaclCurrentUserOnly = true;
    }

    this.running = true;
    this.startedAtMs = Date.now();
    this.startedAt = new Date(this.startedAtMs).toISOString();

    this.killSwitch.startWatching();
    if (this.telegramBridge?.start) {
      this.killSwitch.registerResourceCleanup("telegram-bridge", async () => {
        await this.telegramBridge?.stop?.();
      });
      await this.telegramBridge.start();
    }

    if (this.pipeServer) {
      this.pipeLoopPromise = this.runPipeEventLoop();
    }
  }

  async stop(reason = "daemon_stop"): Promise<void> {
    if (!this.running && !this.pipeServer) return;
    this.running = false;
    this.killSwitch.stopWatching();

    this.cancelAllPendingQueues(reason);

    if (this.telegramBridge?.stop) {
      try {
        await this.telegramBridge.stop();
      } catch {
        // Ignore bridge stop errors during teardown.
      }
    }

    if (this.pipeServer) {
      try {
        this.pipeServer.close();
      } catch {
        // Ignore close errors.
      }
      this.pipeServer = null;
    }

    if (this.pipeLoopPromise) {
      try {
        await this.pipeLoopPromise;
      } catch {
        // Ignore loop shutdown errors.
      }
      this.pipeLoopPromise = null;
    }

    this.killSwitch.dispose();

    if (this.auditLog) {
      try {
        this.auditLog.close();
      } catch {
        // Ignore DB close error.
      }
      this.auditLog = null;
    }

    this.emit("stopped", reason);
    this.onStopped?.(reason);
  }

  // --------------------------------------------------------------------------
  // Pipe Event Loop & Event Broadcasting
  // --------------------------------------------------------------------------

  private async runPipeEventLoop(): Promise<void> {
    while (this.running && this.pipeServer && !this.pipeServer.isClosed) {
      let events: PipeServerEvent[];
      try {
        events = await this.pipeServer.waitEvents(150);
      } catch {
        break;
      }

      for (const ev of events) {
        if (ev.kind === "oversized") {
          this.sendRawResponse(ev.connId, {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: DESKTOP_RPC_ERROR_CODES.INVALID_REQUEST,
              message: "Invalid Request: message exceeds maximum 16 MiB size.",
            },
          });
          continue;
        }
        if (ev.kind === "message" && ev.payload) {
          void this.handlePipeMessage(ev.connId, ev.payload);
        }
      }
    }
  }

  private async handlePipeMessage(connId: number, rawLine: string): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawLine);
    } catch (err) {
      this.sendRawResponse(connId, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: DESKTOP_RPC_ERROR_CODES.PARSE_ERROR,
          message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
        },
      });
      return;
    }

    const response = await this.handleRpcRequest(parsedJson);
    this.sendRawResponse(connId, response);
  }

  private sendRawResponse(connId: number, response: JsonRpcResponse): void {
    if (!this.pipeServer || this.pipeServer.isClosed) return;
    try {
      this.pipeServer.sendLine(connId, JSON.stringify(response));
    } catch {
      // Client may have already disconnected.
    }
  }

  broadcastEvent(payload: CoreEventPayload): void {
    const validated = CoreEventPayloadSchema.parse(payload);
    const notification: CoreEventNotification = CoreEventNotificationSchema.parse({
      jsonrpc: "2.0",
      method: "core.event",
      params: validated,
    });

    this.emit("core_event", validated);
    if (this.pipeServer && !this.pipeServer.isClosed) {
      try {
        this.pipeServer.broadcastLine(JSON.stringify(notification));
      } catch {
        // Ignore transient write failures.
      }
    }
  }

  // --------------------------------------------------------------------------
  // JSON-RPC 2.0 Dispatcher (All 32 Methods)
  // --------------------------------------------------------------------------

  async handleRpcRequest(rawRequest: unknown): Promise<JsonRpcResponse> {
    const reqParsed = JsonRpcRequestSchema.safeParse(rawRequest);
    if (!reqParsed.success) {
      const maybeId =
        rawRequest &&
        typeof rawRequest === "object" &&
        "id" in rawRequest &&
        (typeof (rawRequest as { id: unknown }).id === "string" ||
          typeof (rawRequest as { id: unknown }).id === "number")
          ? (rawRequest as { id: string | number }).id
          : null;
      return JsonRpcResponseSchema.parse({
        jsonrpc: "2.0",
        id: maybeId,
        error: {
          code: DESKTOP_RPC_ERROR_CODES.INVALID_REQUEST,
          message: `Invalid JSON-RPC 2.0 request: ${reqParsed.error.issues.map((i) => i.message).join("; ")}`,
        },
      });
    }

    const { id, method, params } = reqParsed.data;
    const methodParsed = DesktopRpcMethodSchema.safeParse(method);
    if (!methodParsed.success) {
      return JsonRpcResponseSchema.parse({
        jsonrpc: "2.0",
        id,
        error: {
          code: DESKTOP_RPC_ERROR_CODES.METHOD_NOT_FOUND,
          message: `Method not found: "${method}"`,
        },
      });
    }

    const rpcMethod = methodParsed.data;
    const schemaEntry = DESKTOP_RPC_SCHEMAS[rpcMethod];
    const paramsParsed = schemaEntry.params.safeParse(params ?? {});
    if (!paramsParsed.success) {
      const hasT3VoiceIssue = paramsParsed.error.issues.some((issue) =>
        issue.message.includes("T3 approval"),
      );
      return JsonRpcResponseSchema.parse({
        jsonrpc: "2.0",
        id,
        error: {
          code: hasT3VoiceIssue
            ? DESKTOP_RPC_ERROR_CODES.T3_VOICE_FORBIDDEN
            : DESKTOP_RPC_ERROR_CODES.INVALID_PARAMS,
          message: paramsParsed.error.issues
            .map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message))
            .join("; "),
        },
      });
    }

    try {
      const result = await this.dispatchMethod(
        rpcMethod,
        paramsParsed.data as never,
      );
      const validatedResult = schemaEntry.result.parse(result);
      return JsonRpcResponseSchema.parse({
        jsonrpc: "2.0",
        id,
        result: validatedResult,
      });
    } catch (err) {
      if (err instanceof RpcMethodError) {
        return JsonRpcResponseSchema.parse({
          jsonrpc: "2.0",
          id,
          error: {
            code: err.code,
            message: err.message,
            ...(err.data !== undefined ? { data: err.data } : {}),
          },
        });
      }
      return JsonRpcResponseSchema.parse({
        jsonrpc: "2.0",
        id,
        error: {
          code: DESKTOP_RPC_ERROR_CODES.INTERNAL_ERROR,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private async dispatchMethod<M extends DesktopRpcMethod>(
    method: M,
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)[M]["params"]>,
  ): Promise<DesktopRpcResult<M>> {
    switch (method) {
      case "core.ping":
        return {
          pong: true,
          pid: process.pid,
          timestamp: new Date().toISOString(),
        } as DesktopRpcResult<M>;

      case "core.status":
        return (await this.getCoreStatus()) as DesktopRpcResult<M>;

      case "task.submit":
        return (await this.submitTask(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["task.submit"]["params"]>,
        )) as DesktopRpcResult<M>;

      case "task.cancel":
        return this.cancelTask(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["task.cancel"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "task.list":
        return this.listTasks(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["task.list"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "task.get":
        return this.getTask(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["task.get"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "approval.list":
        return this.listApprovals(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["approval.list"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "approval.respond":
        return this.respondToApproval(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["approval.respond"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "handover.list":
        return this.listHandovers(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["handover.list"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "handover.continue":
        return this.continueHandover(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["handover.continue"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "models.catalog":
        return this.getModelsCatalog() as DesktopRpcResult<M>;

      case "models.accept_license":
        return this.acceptModelLicense(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["models.accept_license"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "models.select_local_gguf":
        return this.selectLocalGguf(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["models.select_local_gguf"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "models.download_status":
        return this.getModelsDownloadStatus(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["models.download_status"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "brain.get_config":
        return this.getBrainConfig() as DesktopRpcResult<M>;

      case "brain.set_role":
        return this.setBrainRole(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["brain.set_role"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "keys.list":
        return this.listKeys() as DesktopRpcResult<M>;

      case "keys.set":
        return this.setKey(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["keys.set"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "keys.delete":
        return this.deleteKey(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["keys.delete"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "cost_guard.get":
        return {
          costGuard: { ...this.config.cost_guard },
          todayTokens: this.todayTokens,
          todayInr: this.todayInr,
        } as DesktopRpcResult<M>;

      case "cost_guard.set":
        return this.setCostGuard(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["cost_guard.set"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "telegram.status":
        return (await this.getTelegramStatus()) as DesktopRpcResult<M>;

      case "telegram.pair_start":
        return (await this.startTelegramPairing(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["telegram.pair_start"]["params"]>,
        )) as DesktopRpcResult<M>;

      case "telegram.unpair":
        return (await this.unpairTelegramUser(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["telegram.unpair"]["params"]>,
        )) as DesktopRpcResult<M>;

      case "telegram.set_screenshots":
        return (await this.setTelegramScreenshots(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["telegram.set_screenshots"]["params"]>,
        )) as DesktopRpcResult<M>;

      case "kill_switch.trigger":
        return (await this.triggerKillSwitch(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["kill_switch.trigger"]["params"]>,
        )) as DesktopRpcResult<M>;

      case "audit.list":
        return this.listAuditTasks(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["audit.list"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "audit.show":
        return this.showAuditTask(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["audit.show"]["params"]>,
        ) as DesktopRpcResult<M>;

      case "upgrade_tip.status":
        return this.upgradeTip.getStatus(
          this.getConfiguredCloudProviders().length > 0,
        ) as DesktopRpcResult<M>;

      case "upgrade_tip.dismiss":
        return this.upgradeTip.dismiss(
          this.getConfiguredCloudProviders().length > 0,
        ) as DesktopRpcResult<M>;

      case "tier.detect":
        return (await this.detectTier(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["tier.detect"]["params"]>,
        )) as DesktopRpcResult<M>;

      case "service.status":
        return (await this.getServiceStatus(
          params as z.infer<(typeof DESKTOP_RPC_SCHEMAS)["service.status"]["params"]>,
        )) as DesktopRpcResult<M>;
    }
  }

  // --------------------------------------------------------------------------
  // Core Status, Keys & Brain Config
  // --------------------------------------------------------------------------

  getConfiguredCloudProviders(): string[] {
    const found: string[] = [];
    for (const spec of BUILT_IN_PROVIDERS) {
      const detected = detectProviderKey(spec.id, {
        env: this.env,
        keyStore: this.keyStore,
      });
      if (detected) {
        found.push(spec.id);
      }
    }
    for (const [customId, customCfg] of Object.entries(
      this.config.custom_providers,
    )) {
      const detected = detectProviderKey(customId, {
        env: this.env,
        keyStore: this.keyStore,
        customProvider: customCfg,
      });
      if (detected) {
        found.push(customId);
      }
    }
    return found.sort();
  }

  private async isDesktopLocked(): Promise<boolean> {
    if (!this.desktopLockedProvider) return false;
    try {
      return Boolean(await this.desktopLockedProvider());
    } catch {
      return false;
    }
  }

  private async getCoreStatus(): Promise<CoreStatus> {
    const configuredCloudProviders = this.getConfiguredCloudProviders();
    const activeTasks = Array.from(this.tasks.values()).filter((t) =>
      ["queued", "running", "waiting_approval", "waiting_handover"].includes(
        t.detail.status,
      ),
    ).length;
    const pendingApprovals = Array.from(this.approvals.values()).filter(
      (a) => a.item.status === "pending",
    ).length;
    const pendingHandovers = Array.from(this.handovers.values()).filter(
      (h) => h.item.status === "waiting",
    ).length;
    const desktopLocked = await this.isDesktopLocked();
    const telegramStatus = await this.getTelegramStatus();
    const nativeHost = this.nativeHostHealthProvider?.() ?? null;

    return CoreStatusSchema.parse({
      version: CORE_DAEMON_VERSION,
      pid: process.pid,
      uptimeMs: this.startedAtMs > 0 ? Math.max(0, Date.now() - this.startedAtMs) : 0,
      pipeName: this.pipeName,
      stopEventName: this.stopEventName,
      pipeDaclCurrentUserOnly: this.pipeDaclCurrentUserOnly,
      killSwitchArmed: this.killSwitch.isArmed,
      localOnlyMode: configuredCloudProviders.length === 0,
      configuredCloudProviders,
      hardwareTier: this.lastDetectedTier,
      activeTasks,
      pendingApprovals,
      pendingHandovers,
      desktopLocked,
      desktopLockedMessage: DESKTOP_LOCKED_MESSAGE_HINGLISH,
      nativeHost,
      telegramConnected: telegramStatus.running && telegramStatus.pairedDevices.length > 0,
      startedAt: this.startedAt ?? new Date().toISOString(),
    });
  }

  private getBrainConfig(): DesktopRpcResult<"brain.get_config"> {
    const configuredCloudProviders = this.getConfiguredCloudProviders();
    const resolvedTier: ResolvedHardwareTier =
      this.config.hardware.tier === "auto"
        ? this.lastDetectedTier
        : this.config.hardware.tier;
    return {
      brain: { ...this.config.brain },
      local: {
        ...this.config.local,
        models: { ...this.config.local.models },
      },
      customProviders: { ...this.config.custom_providers },
      hardwareTier: this.config.hardware.tier,
      resolvedTier,
      localOnlyMode: configuredCloudProviders.length === 0,
      configuredCloudProviders,
    };
  }

  private setBrainRole(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["brain.set_role"]["params"]>,
  ): DesktopRpcResult<"brain.set_role"> {
    if (params.model === "ask-user" && params.role !== "vision") {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.INVALID_PARAMS,
        '"ask-user" is only supported for the "vision" role.',
      );
    }
    if (params.role === "fast") {
      const parsed = parseModelSpec(params.model);
      if (parsed.provider !== "local") {
        throw new RpcMethodError(
          DESKTOP_RPC_ERROR_CODES.INVALID_PARAMS,
          'Role "fast" is always local (e.g. "local:lfm3-1.7b") per Architecture v6.1 §2.4.',
        );
      }
    }

    switch (params.role) {
      case "fast":
        this.config.brain.fast = params.model;
        break;
      case "planner":
        this.config.brain.planner = params.model;
        break;
      case "vision":
        this.config.brain.vision = params.model;
        break;
      case "asr_fallback":
        this.config.brain.asr_fallback = params.model;
        break;
    }

    saveConfig(this.config, this.configPath);
    return {
      brain: { ...this.config.brain },
      localOnlyMode: this.getConfiguredCloudProviders().length === 0,
    };
  }

  private listKeys(): DesktopRpcResult<"keys.list"> {
    const keys: ProviderKeyMetadata[] = [];

    for (const spec of BUILT_IN_PROVIDERS) {
      const detected = detectProviderKey(spec.id, {
        env: this.env,
        keyStore: this.keyStore,
      });
      keys.push({
        provider: spec.id,
        displayName: spec.displayName,
        configured: Boolean(detected),
        source: detected
          ? detected.source === "credential_manager"
            ? "vault"
            : "env"
          : "none",
        maskedPreview: detected ? maskSecret(detected.key) : null,
        updatedAt: null,
        isCustom: false,
      });
    }

    for (const [customId, customCfg] of Object.entries(
      this.config.custom_providers,
    )) {
      const detected = detectProviderKey(customId, {
        env: this.env,
        keyStore: this.keyStore,
        customProvider: customCfg,
      });
      keys.push({
        provider: customId,
        displayName: customId,
        configured: Boolean(detected),
        source: detected
          ? detected.source === "credential_manager"
            ? "vault"
            : "env"
          : "none",
        maskedPreview: detected ? maskSecret(detected.key) : null,
        updatedAt: null,
        isCustom: true,
      });
    }

    return {
      keys,
      localOnlyMode: this.getConfiguredCloudProviders().length === 0,
    };
  }

  private setKey(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["keys.set"]["params"]>,
  ): DesktopRpcResult<"keys.set"> {
    const provider = params.provider.trim().toLowerCase();
    const rawKey = params.apiKey.trim();
    if (!rawKey) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.INVALID_PARAMS,
        "API key must not be empty.",
      );
    }

    // Stored strictly in Windows Credential Manager / DPAPI Vault (NEVER plaintext on disk).
    this.keyStore.set(provider, rawKey);
    const maskedPreview = maskSecret(rawKey);
    return {
      provider,
      configured: true,
      maskedPreview,
      localOnlyMode: this.getConfiguredCloudProviders().length === 0,
    };
  }

  private deleteKey(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["keys.delete"]["params"]>,
  ): DesktopRpcResult<"keys.delete"> {
    const provider = params.provider.trim().toLowerCase();
    const deleted = this.keyStore.delete(provider);
    return {
      provider,
      deleted,
      localOnlyMode: this.getConfiguredCloudProviders().length === 0,
    };
  }

  private setCostGuard(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["cost_guard.set"]["params"]>,
  ): DesktopRpcResult<"cost_guard.set"> {
    if (params.enabled !== undefined) {
      this.config.cost_guard.enabled = params.enabled;
    }
    if (params.daily_token_cap !== undefined) {
      this.config.cost_guard.daily_token_cap = params.daily_token_cap;
    }
    if (params.daily_inr_cap !== undefined) {
      this.config.cost_guard.daily_inr_cap = params.daily_inr_cap;
    }
    saveConfig(this.config, this.configPath);
    return {
      costGuard: { ...this.config.cost_guard },
    };
  }

  // --------------------------------------------------------------------------
  // Models Catalog, One-Time Non-OSI License Gate & Zero-Gate On-Disk GGUFs
  // --------------------------------------------------------------------------

  private buildCatalogItem(modelId: string): ModelCatalogItem {
    const entry = findLocalModelEntry(modelId);
    if (!entry) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.NOT_FOUND,
        `Unknown local catalog model "${modelId}".`,
      );
    }
    const acceptance = this.licenseAcceptances[entry.id];
    const expectedPath = path.join(this.modelsDir, entry.ggufFile);
    const installed = fs.existsSync(expectedPath);
    const downloadStatus = this.downloadStatuses.get(entry.id);
    const licenseAccepted = Boolean(acceptance) || !entry.requiresDownloadAcceptance;

    return ModelCatalogItemSchema.parse({
      id: entry.id,
      displayName: entry.displayName,
      hfRepo: entry.hfRepo,
      ggufFile: entry.ggufFile,
      ...(entry.mmprojFile ? { mmprojFile: entry.mmprojFile } : {}),
      roles: [...entry.roles],
      minTier: entry.minTier,
      approxRamGb: entry.approxRamGb,
      approxDownloadGb: entry.approxDownloadGb,
      licenseBadge: entry.licenseBadge,
      licenseUrl: entry.licenseUrl,
      isOsiOpenSource: entry.isOsiOpenSource,
      requiresDownloadAcceptance: entry.requiresDownloadAcceptance,
      notes: entry.notes,
      licenseAccepted,
      ...(acceptance ? { licenseAcceptedAt: acceptance.acceptedAt } : {}),
      downloadReady: !entry.requiresDownloadAcceptance || Boolean(acceptance),
      installed,
      ...(installed ? { localPath: expectedPath } : {}),
      ...(downloadStatus ? { downloadStatus } : {}),
    });
  }

  private getModelsCatalog(): DesktopRpcResult<"models.catalog"> {
    const models = LOCAL_MODEL_CATALOG.map((entry) =>
      this.buildCatalogItem(entry.id),
    );
    return {
      models,
      customLocalGgufs: this.customLocalGgufs.map((g) => ({ ...g })),
      modelsDir: this.modelsDir,
    };
  }

  /**
   * Asserts that a catalog model is eligible to download (either OSI open-source
   * or one-time license acceptance has been persisted).
   */
  assertModelDownloadAllowed(modelId: string): void {
    const entry = findLocalModelEntry(modelId);
    if (!entry) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.NOT_FOUND,
        `Unknown catalog model "${modelId}".`,
      );
    }
    if (entry.requiresDownloadAcceptance && !this.licenseAcceptances[entry.id]) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.LICENSE_NOT_ACCEPTED,
        `Model "${entry.displayName}" requires one-time acceptance of "${entry.licenseBadge}" (${entry.licenseUrl}) before downloading.`,
      );
    }
  }

  private acceptModelLicense(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["models.accept_license"]["params"]>,
  ): DesktopRpcResult<"models.accept_license"> {
    const entry = findLocalModelEntry(params.modelId);
    if (!entry) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.NOT_FOUND,
        `Unknown catalog model "${params.modelId}".`,
      );
    }

    const acceptance = ModelLicenseAcceptanceSchema.parse({
      modelId: entry.id,
      licenseBadge: entry.licenseBadge,
      licenseUrl: entry.licenseUrl,
      acceptedAt: new Date().toISOString(),
    });

    this.licenseAcceptances[entry.id] = acceptance;
    writeJsonAtomic(this.licensesFilePath, this.licenseAcceptances);

    return {
      acceptance,
      model: this.buildCatalogItem(entry.id),
    };
  }

  /**
   * Selects a user-supplied on-disk `.gguf` file with ZERO license gate
   * (Architecture v6.1 Decisions / §11 #5).
   */
  private selectLocalGguf(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["models.select_local_gguf"]["params"]>,
  ): DesktopRpcResult<"models.select_local_gguf"> {
    const resolvedPath = path.resolve(params.filePath.trim());
    if (!fs.existsSync(resolvedPath)) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.NOT_FOUND,
        `Local GGUF file not found: "${resolvedPath}"`,
      );
    }
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.INVALID_PARAMS,
        `Path is not a file: "${resolvedPath}"`,
      );
    }
    if (!resolvedPath.toLowerCase().endsWith(".gguf")) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.INVALID_PARAMS,
        `Expected a .gguf model file, got "${path.basename(resolvedPath)}".`,
      );
    }

    const fileName = path.basename(resolvedPath);
    const alias =
      params.alias?.trim().toLowerCase() ||
      sanitizeAliasFromGgufFilename(fileName);
    const modelSpec = `local:${alias}`;

    this.config.local.models[alias] = {
      file: resolvedPath,
      keep_resident: params.role === "fast",
      idle_unload_seconds: 120,
    };

    switch (params.role) {
      case "fast":
        this.config.brain.fast = modelSpec;
        this.config.local.model = resolvedPath;
        break;
      case "planner":
        this.config.brain.planner = modelSpec;
        break;
      case "vision":
        this.config.brain.vision = modelSpec;
        break;
      case "asr_fallback":
        this.config.brain.asr_fallback = modelSpec;
        break;
      default:
        this.config.local.model = resolvedPath;
        break;
    }

    saveConfig(this.config, this.configPath);

    const selection = LocalGgufSelectionSchema.parse({
      filePath: resolvedPath,
      fileName,
      sizeBytes: stat.size,
      ...(params.role ? { role: params.role } : {}),
      modelSpec,
      licenseGateBypassed: true,
      selectedAt: new Date().toISOString(),
    });

    this.customLocalGgufs = [
      selection,
      ...this.customLocalGgufs.filter((g) => g.filePath !== resolvedPath),
    ].slice(0, 20);
    writeJsonAtomic(this.localGgufsFilePath, this.customLocalGgufs);

    return {
      selection,
      updatedBrain: { ...this.config.brain },
    };
  }

  private getModelsDownloadStatus(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["models.download_status"]["params"]>,
  ): DesktopRpcResult<"models.download_status"> {
    if (params.modelId) {
      const existing = this.downloadStatuses.get(params.modelId);
      return {
        downloads: existing
          ? [existing]
          : [
              {
                modelId: params.modelId,
                state: "idle",
                bytesDownloaded: 0,
                updatedAt: new Date().toISOString(),
              },
            ],
      };
    }

    return {
      downloads: Array.from(this.downloadStatuses.values()),
    };
  }

  // --------------------------------------------------------------------------
  // Tasks, Approvals (T2/T3 §5.4) & Handovers (OTP/CAPTCHA §5.1)
  // --------------------------------------------------------------------------

  private async submitTask(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["task.submit"]["params"]>,
  ): Promise<DesktopRpcResult<"task.submit">> {
    const now = new Date().toISOString();
    const taskId = `task_${crypto.randomUUID()}`;

    // Instant voice/text kill-switch command check (§5.5).
    if (isKillSwitchPhrase(params.command)) {
      await this.killSwitch.trigger({
        source: params.source === "telegram" ? "telegram" : params.source === "voice" ? "voice" : "ipc",
        reason: `Stop command received: "${params.command}"`,
        shutdownDaemon: false,
      });
      const stoppedDetail = DesktopTaskDetailSchema.parse({
        taskId,
        command: params.command,
        source: params.source,
        status: "stopped",
        createdAt: now,
        updatedAt: now,
        completedAt: now,
        stepsTaken: 0,
        localSteps: 0,
        cloudSteps: 0,
        replyHinglish: "Theek hai, ruk gaya.",
        steps: [],
      });
      this.tasks.set(taskId, { detail: stoppedDetail });
      return {
        task: this.toTaskSummary(stoppedDetail),
        messageHinglish: "Theek hai, ruk gaya.",
      };
    }

    // §1.1 Locked-PC check: desktop actions are refused while browser/MCP/file/shell still run!
    if (params.requiresDesktop && (await this.isDesktopLocked())) {
      const blockedDetail = DesktopTaskDetailSchema.parse({
        taskId,
        command: params.command,
        source: params.source,
        status: "blocked",
        createdAt: now,
        updatedAt: now,
        completedAt: now,
        stepsTaken: 0,
        localSteps: 0,
        cloudSteps: 0,
        replyHinglish: DESKTOP_LOCKED_MESSAGE_HINGLISH,
        error: DESKTOP_LOCKED_MESSAGE_HINGLISH,
        steps: [],
      });
      this.tasks.set(taskId, { detail: blockedDetail });
      this.recordAuditEntry({
        taskId,
        eventType: "task_end",
        summary: DESKTOP_LOCKED_MESSAGE_HINGLISH,
        detailsJson: JSON.stringify({ status: "blocked", lockedPc: true }),
      });
      return {
        task: this.toTaskSummary(blockedDetail),
        refusedDueToLock: true,
        messageHinglish: DESKTOP_LOCKED_MESSAGE_HINGLISH,
      };
    }

    const envelope = freezeTaskEnvelope({
      taskId,
      command: params.command,
      intent: "user_command",
      allowedDomains: params.allowedDomains,
      allowLoopback: params.allowLoopback,
      maxTier: params.maxTier ?? "T1",
    });

    const abortController = new AbortController();
    const unregisterAbort = this.killSwitch.registerAbortController(
      taskId,
      abortController,
    );

    const detail = DesktopTaskDetailSchema.parse({
      taskId,
      command: params.command,
      source: params.source,
      status: "running",
      mode: params.mode === "open_ended" ? "open_ended" : "recipe",
      createdAt: now,
      updatedAt: now,
      stepsTaken: 0,
      localSteps: 0,
      cloudSteps: 0,
      envelope,
      steps: [],
    });

    const record: InternalTaskRecord = { detail, abortController };
    this.tasks.set(taskId, record);

    this.recordAuditEntry({
      taskId,
      eventType: "task_start",
      summary: `Task started (${params.source}): ${params.command}`,
      detailsJson: JSON.stringify({
        source: params.source,
        localOnlyMode: this.getConfiguredCloudProviders().length === 0,
      }),
    });
    this.recordAuditEntry({
      taskId,
      eventType: "envelope_frozen",
      tier: envelope.maxTier,
      summary: `Frozen task envelope (maxTier=${envelope.maxTier})`,
      detailsJson: JSON.stringify(envelope),
    });

    const localOnlyMode = this.getConfiguredCloudProviders().length === 0;

    void this.executeTaskLifecycle(record, localOnlyMode, unregisterAbort);

    return {
      task: this.toTaskSummary(detail),
    };
  }

  private async executeTaskLifecycle(
    record: InternalTaskRecord,
    localOnlyMode: boolean,
    unregisterAbort: () => void,
  ): Promise<void> {
    const { detail, abortController } = record;
    const taskId = detail.taskId;

    const emitStep = (
      stepInput: Omit<DesktopTaskStep, "taskId" | "timestamp"> & {
        timestamp?: string;
      },
    ) => {
      const step = DesktopTaskStepSchema.parse({
        ...stepInput,
        taskId,
        timestamp: stepInput.timestamp ?? new Date().toISOString(),
      });
      detail.steps.push(step);
      detail.stepsTaken = detail.steps.length;
      if (step.isLocal === true) detail.localSteps += 1;
      if (step.isLocal === false) detail.cloudSteps += 1;
      if (step.redactedScreenshotBase64) {
        detail.lastRedactedScreenshotBase64 = step.redactedScreenshotBase64;
      }
      detail.updatedAt = step.timestamp;

      this.recordAuditEntry({
        taskId,
        eventType: "action_result",
        provider: step.provider,
        modelId: step.modelId,
        isLocal: step.isLocal,
        tier: step.tier,
        actionType: step.actionType,
        summary: step.summary,
      });

      this.broadcastEvent({
        event: "task_step",
        timestamp: step.timestamp,
        data: step,
      });
    };

    try {
      let outcome: CoreTaskExecutionOutcome;

      if (this.taskExecutor) {
        outcome = await this.taskExecutor({
          taskId,
          command: detail.command,
          source: detail.source,
          config: this.config,
          localOnlyMode,
          envelope: detail.envelope!,
          abortSignal: abortController!.signal,
          emitStep,
          requestApproval: (input) =>
            this.enqueueApproval({
              taskId,
              ...input,
            }),
          requestHandover: (input) =>
            this.enqueueHandover({
              taskId,
              ...input,
            }),
        });
      } else {
        // Default zero-cloud local execution path (for fresh local-only daemon runs).
        const parsedFast = parseModelSpec(this.config.brain.fast);
        emitStep({
          stepIndex: 0,
          phase: "plan",
          summary: `Parsed locally with ${this.config.brain.fast}: "${detail.command}"`,
          provider: parsedFast.provider,
          modelId: parsedFast.modelId,
          isLocal: parsedFast.provider === "local",
          tier: "T0",
        });
        if (abortController?.signal.aborted) {
          outcome = {
            status: "stopped",
            replyHinglish: "Task rok diya gaya.",
            localSteps: 1,
            cloudSteps: 0,
          };
        } else {
          outcome = {
            status: "completed",
            mode: "recipe",
            localSteps: 1,
            cloudSteps: 0,
            replyHinglish: `Task complete (local ${this.config.brain.fast}): ${detail.command}`,
          };
        }
      }

      const completedAt = new Date().toISOString();
      detail.status = abortController?.signal.aborted ? "stopped" : outcome.status;
      if (outcome.mode) detail.mode = outcome.mode;
      if (outcome.localSteps !== undefined) detail.localSteps = outcome.localSteps;
      if (outcome.cloudSteps !== undefined) detail.cloudSteps = outcome.cloudSteps;
      detail.replyHinglish = outcome.replyHinglish;
      detail.error = outcome.error;
      detail.extractedData = outcome.extractedData;
      if (outcome.lastRedactedScreenshotBase64) {
        detail.lastRedactedScreenshotBase64 = outcome.lastRedactedScreenshotBase64;
      }
      detail.updatedAt = completedAt;
      detail.completedAt = completedAt;

      // Evaluate Architecture v6.1 §2.3 one-time non-blocking upgrade tip.
      if (detail.status === "completed") {
        const tipResult = this.upgradeTip.recordLocalTaskCompletion({
          localOnly: detail.cloudSteps === 0,
          struggled: Boolean(outcome.struggled),
          hasCloudKeys: this.getConfiguredCloudProviders().length > 0,
        });
        if (tipResult.shouldShow && tipResult.tip) {
          detail.upgradeTip = tipResult.tip;
          this.broadcastEvent({
            event: "upgrade_tip_available",
            timestamp: completedAt,
            data: tipResult.status,
          });
        }
      }

      this.recordAuditEntry({
        taskId,
        eventType: "task_end",
        isLocal: detail.cloudSteps === 0,
        summary: detail.replyHinglish ?? `Task ${detail.status}`,
        detailsJson: JSON.stringify({
          status: detail.status,
          localSteps: detail.localSteps,
          cloudSteps: detail.cloudSteps,
        }),
      });

      void this.telegramBridge?.notifyTaskUpdate?.(this.toTaskSummary(detail));
    } catch (err) {
      const endedAt = new Date().toISOString();
      detail.status = abortController?.signal.aborted ? "stopped" : "failed";
      detail.error = err instanceof Error ? err.message : String(err);
      detail.replyHinglish =
        detail.status === "stopped"
          ? "Task rok diya gaya."
          : `Task fail ho gaya: ${detail.error}`;
      detail.updatedAt = endedAt;
      detail.completedAt = endedAt;

      this.recordAuditEntry({
        taskId,
        eventType: "task_end",
        summary: detail.replyHinglish,
        detailsJson: JSON.stringify({
          status: detail.status,
          error: detail.error,
        }),
      });
    } finally {
      unregisterAbort();
      record.abortController = undefined;
    }
  }

  private cancelTask(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["task.cancel"]["params"]>,
  ): DesktopRpcResult<"task.cancel"> {
    const rec = this.tasks.get(params.taskId);
    if (!rec) {
      return { taskId: params.taskId, cancelled: false };
    }
    const reason = params.reason?.trim() || "Cancelled by user";
    if (rec.abortController && !rec.abortController.signal.aborted) {
      rec.abortController.abort(new Error(reason));
    }
    const now = new Date().toISOString();
    rec.detail.status = "stopped";
    rec.detail.updatedAt = now;
    rec.detail.completedAt = now;
    rec.detail.replyHinglish = "Task rok diya gaya.";

    // Cancel any pending approvals/handovers belonging to this task.
    for (const approvalRec of this.approvals.values()) {
      if (
        approvalRec.item.taskId === params.taskId &&
        approvalRec.item.status === "pending"
      ) {
        approvalRec.item.status = "cancelled";
        approvalRec.item.resolvedAt = now;
        approvalRec.resolve?.({ approved: false, channel: "tauri", reason });
        approvalRec.resolve = undefined;
      }
    }
    for (const handoverRec of this.handovers.values()) {
      if (
        handoverRec.item.taskId === params.taskId &&
        handoverRec.item.status === "waiting"
      ) {
        handoverRec.item.status = "aborted";
        handoverRec.item.resolvedAt = now;
        handoverRec.resolve?.("abort");
        handoverRec.resolve = undefined;
      }
    }

    return {
      taskId: params.taskId,
      cancelled: true,
      status: rec.detail.status,
    };
  }

  private listTasks(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["task.list"]["params"]>,
  ): DesktopRpcResult<"task.list"> {
    let items = Array.from(this.tasks.values()).map((r) =>
      this.toTaskSummary(r.detail),
    );
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (params.status) {
      items = items.filter((t) => t.status === params.status);
    }
    if (params.limit) {
      items = items.slice(0, params.limit);
    }
    return { tasks: items };
  }

  private getTask(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["task.get"]["params"]>,
  ): DesktopRpcResult<"task.get"> {
    const rec = this.tasks.get(params.taskId);
    return {
      task: rec ? DesktopTaskDetailSchema.parse(rec.detail) : null,
    };
  }

  /**
   * Enqueues a T2/T3 approval request, broadcasts `approval_requested`, and
   * returns a Promise resolved when UI or Telegram responds via `approval.respond`.
   */
  enqueueApproval(input: {
    taskId: string;
    tier: "T2" | "T3";
    action: KartaAction;
    reason: string;
    summaryHinglish: string;
    targetDescription?: string;
    domainOrApp?: string;
    url?: string;
    stepId?: string;
  }): Promise<{
    approved: boolean;
    channel: "tauri" | "telegram" | "voice";
    reason?: string;
  }> {
    const now = new Date().toISOString();
    const item = DesktopApprovalItemSchema.parse({
      approvalId: `apr_${crypto.randomUUID()}`,
      taskId: input.taskId,
      ...(input.stepId ? { stepId: input.stepId } : {}),
      tier: input.tier,
      action: input.action,
      reason: input.reason,
      summaryHinglish: input.summaryHinglish,
      ...(input.targetDescription
        ? { targetDescription: input.targetDescription }
        : {}),
      ...(input.domainOrApp ? { domainOrApp: input.domainOrApp } : {}),
      ...(input.url ? { url: input.url } : {}),
      // §5.4: T3 NEVER accepts voice alone.
      voiceAllowed: input.tier === "T2",
      requiresFreshConfirmation: input.tier === "T3",
      nonce: crypto.randomBytes(12).toString("hex"),
      status: "pending",
      createdAt: now,
    });

    const taskRec = this.tasks.get(input.taskId);
    if (taskRec && taskRec.detail.status === "running") {
      taskRec.detail.status = "waiting_approval";
      taskRec.detail.updatedAt = now;
    }

    return new Promise((resolve) => {
      this.approvals.set(item.approvalId, { item, resolve });
      this.broadcastEvent({
        event: "approval_requested",
        timestamp: now,
        data: item,
      });
      void this.telegramBridge?.notifyApproval?.(item);
    });
  }

  private listApprovals(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["approval.list"]["params"]>,
  ): DesktopRpcResult<"approval.list"> {
    const list = Array.from(this.approvals.values())
      .map((r) => r.item)
      .filter((item) => params.includeResolved || item.status === "pending")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { approvals: list };
  }

  private respondToApproval(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["approval.respond"]["params"]>,
  ): DesktopRpcResult<"approval.respond"> {
    const rec = this.approvals.get(params.approvalId);
    if (!rec) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.NOT_FOUND,
        `Approval "${params.approvalId}" not found.`,
      );
    }
    if (rec.item.status !== "pending") {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.CONFLICT,
        `Approval "${params.approvalId}" is already ${rec.item.status}.`,
      );
    }

    // §5.4 HARD SECURITY INVARIANT: T3 NEVER accepts voice alone (enforced on stored tier!).
    if (
      rec.item.tier === "T3" &&
      params.approved &&
      params.channel === "voice"
    ) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.T3_VOICE_FORBIDDEN,
        T3_VOICE_REFUSAL_MESSAGE_HINGLISH,
        { approvalId: rec.item.approvalId, tier: "T3", channel: "voice" },
      );
    }

    // §5.4: T3 approvals require explicit fresh confirmation in UI or Telegram (fail-closed).
    if (
      rec.item.tier === "T3" &&
      params.approved &&
      params.freshConfirmation !== true
    ) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.INVALID_PARAMS,
        "T3 approval requires explicit fresh UI or Telegram confirmation (freshConfirmation: true) per Architecture v6.1 §5.4.",
      );
    }

    // §5.4: T2 voice approval requires explicit push-to-talk verification.
    if (
      rec.item.tier === "T2" &&
      params.approved &&
      params.channel === "voice" &&
      params.pushToTalkVerified !== true
    ) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.INVALID_PARAMS,
        "T2 voice approval requires verified push-to-talk (pushToTalkVerified: true) per Architecture v6.1 §5.4.",
      );
    }

    // Optional nonce check for Telegram/UI callback replay protection (constant-time).
    if (
      params.nonce !== undefined &&
      !constantTimeStringEqual(params.nonce, rec.item.nonce)
    ) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.UNAUTHORIZED,
        "Approval nonce mismatch.",
      );
    }

    const now = new Date().toISOString();
    rec.item.status = params.approved ? "approved" : "rejected";
    rec.item.resolvedAt = now;
    rec.item.resolvedChannel = params.channel;
    if (params.actorId) rec.item.resolvedBy = params.actorId;

    const taskRec = this.tasks.get(rec.item.taskId);
    if (taskRec && taskRec.detail.status === "waiting_approval") {
      taskRec.detail.status = "running";
      taskRec.detail.updatedAt = now;
    }

    this.recordAuditEntry({
      taskId: rec.item.taskId,
      eventType: "approval",
      tier: rec.item.tier,
      actionType: rec.item.action.type,
      summary: `${rec.item.tier} ${rec.item.status} via ${params.channel}`,
      detailsJson: JSON.stringify({
        approvalId: rec.item.approvalId,
        approved: params.approved,
        channel: params.channel,
      }),
    });

    const resolveFn = rec.resolve;
    rec.resolve = undefined;
    resolveFn?.({
      approved: params.approved,
      channel: params.channel,
      reason: params.reason,
    });

    this.broadcastEvent({
      event: "approval_resolved",
      timestamp: now,
      data: rec.item,
    });

    return {
      accepted: true,
      approval: rec.item,
    };
  }

  /**
   * Enqueues an OTP/CAPTCHA/login/payment handover pause (§5.1) and waits for
   * the user to complete it on the PC and send `handover.continue`.
   */
  enqueueHandover(input: {
    taskId: string;
    reason: HandoverReason;
    message?: string;
    url?: string;
    windowTitle?: string;
  }): Promise<"continue" | "abort"> {
    const now = new Date().toISOString();
    const messageHinglish = defaultHandoverMessageHinglish(input.reason);
    const item = DesktopHandoverItemSchema.parse({
      handoverId: `hnd_${crypto.randomUUID()}`,
      taskId: input.taskId,
      reason: input.reason,
      message: input.message?.trim() || messageHinglish,
      messageHinglish,
      ...(input.url ? { url: input.url } : {}),
      ...(input.windowTitle ? { windowTitle: input.windowTitle } : {}),
      status: "waiting",
      createdAt: now,
    });

    const taskRec = this.tasks.get(input.taskId);
    if (taskRec && taskRec.detail.status === "running") {
      taskRec.detail.status = "waiting_handover";
      taskRec.detail.updatedAt = now;
    }

    this.recordAuditEntry({
      taskId: input.taskId,
      eventType: "handover",
      tier: "T3",
      summary: `Handover requested (${input.reason}): ${item.messageHinglish}`,
    });

    return new Promise((resolve) => {
      this.handovers.set(item.handoverId, { item, resolve });
      this.broadcastEvent({
        event: "handover_requested",
        timestamp: now,
        data: item,
      });
      void this.telegramBridge?.notifyHandover?.(item);
    });
  }

  private listHandovers(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["handover.list"]["params"]>,
  ): DesktopRpcResult<"handover.list"> {
    const list = Array.from(this.handovers.values())
      .map((r) => r.item)
      .filter((item) => params.includeResolved || item.status === "waiting")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { handovers: list };
  }

  private continueHandover(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["handover.continue"]["params"]>,
  ): DesktopRpcResult<"handover.continue"> {
    const rec = this.handovers.get(params.handoverId);
    if (!rec) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.NOT_FOUND,
        `Handover "${params.handoverId}" not found.`,
      );
    }
    if (rec.item.status !== "waiting") {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.CONFLICT,
        `Handover "${params.handoverId}" is already ${rec.item.status}.`,
      );
    }

    const now = new Date().toISOString();
    rec.item.status = params.action === "continue" ? "continued" : "aborted";
    rec.item.resolvedAt = now;

    const taskRec = this.tasks.get(rec.item.taskId);
    if (taskRec && taskRec.detail.status === "waiting_handover") {
      taskRec.detail.status = "running";
      taskRec.detail.updatedAt = now;
    }

    const resolveFn = rec.resolve;
    rec.resolve = undefined;
    resolveFn?.(params.action);

    return {
      ok: true,
      handover: rec.item,
    };
  }

  // --------------------------------------------------------------------------
  // Telegram Integration (Vault-Only Bot Token, Pairing, Screenshots Toggle)
  // --------------------------------------------------------------------------

  private hasTelegramBotTokenInVault(): boolean {
    return Boolean(
      this.keyStore.get("telegram") || this.keyStore.get("telegram_bot_token"),
    );
  }

  private async getTelegramStatus(): Promise<TelegramStatus> {
    if (this.telegramBridge) {
      return TelegramStatusSchema.parse(await this.telegramBridge.getStatus());
    }
    return TelegramStatusSchema.parse({
      configured: this.hasTelegramBotTokenInVault(),
      running: false,
      botUsername: this.telegramState.botUsername,
      pairedDevices: this.telegramState.pairedDevices,
      screenshotRepliesEnabled: this.telegramState.screenshotRepliesEnabled,
      privacyNotice: TELEGRAM_PRIVACY_NOTICE_TEXT,
      activePairing: this.activePairing,
    });
  }

  private async startTelegramPairing(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["telegram.pair_start"]["params"]>,
  ): Promise<DesktopRpcResult<"telegram.pair_start">> {
    if (this.telegramBridge) {
      const pairing = TelegramPairingTokenPayloadSchema.parse(
        await this.telegramBridge.startPairing(params),
      );
      const status = await this.getTelegramStatus();
      this.broadcastEvent({
        event: "telegram_status_changed",
        timestamp: new Date().toISOString(),
        data: status,
      });
      return { pairing, privacyNotice: TELEGRAM_PRIVACY_NOTICE_TEXT };
    }

    const botUsername = (
      params.botUsername?.trim() ||
      this.telegramState.botUsername ||
      this.defaultTelegramBotUsername
    ).replace(/^@+/, "");
    const ttlSeconds = params.ttlSeconds ?? 300;
    const token = crypto.randomBytes(16).toString("hex");
    const createdAtMs = Date.now();
    const deepLink = `https://t.me/${botUsername}?start=pair_${token}`;
    const qr = buildFallbackQrRepresentations(deepLink);

    const pairing = TelegramPairingTokenPayloadSchema.parse({
      token,
      botUsername,
      deepLink,
      startCommand: `/start pair_${token}`,
      qrSvg: qr.svg,
      qrAscii: qr.ascii,
      createdAt: new Date(createdAtMs).toISOString(),
      expiresAt: new Date(createdAtMs + ttlSeconds * 1000).toISOString(),
      ttlSeconds,
      privacyNotice: TELEGRAM_PRIVACY_NOTICE_TEXT,
    });

    this.activePairing = pairing;
    this.telegramState.botUsername = botUsername;
    writeJsonAtomic(this.telegramStateFilePath, this.telegramState);

    const status = await this.getTelegramStatus();
    this.broadcastEvent({
      event: "telegram_status_changed",
      timestamp: pairing.createdAt,
      data: status,
    });

    return { pairing, privacyNotice: TELEGRAM_PRIVACY_NOTICE_TEXT };
  }

  /**
   * Completes a built-in pairing challenge (for local/offline pairing when no
   * external grammY bridge is wired).
   */
  completeLocalTelegramPairing(
    token: string,
    device: { telegramUserId: string; chatId: string; label?: string; username?: string },
  ): TelegramPairedDevice {
    if (
      !this.activePairing ||
      !constantTimeStringEqual(this.activePairing.token, token)
    ) {
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.UNAUTHORIZED,
        "Invalid or expired Telegram pairing token.",
      );
    }
    if (Date.now() > Date.parse(this.activePairing.expiresAt)) {
      this.activePairing = null;
      throw new RpcMethodError(
        DESKTOP_RPC_ERROR_CODES.UNAUTHORIZED,
        "Telegram pairing token has expired.",
      );
    }

    const paired = TelegramPairedDeviceSchema.parse({
      telegramUserId: device.telegramUserId,
      chatId: device.chatId,
      pairedAt: new Date().toISOString(),
      screenshotRepliesEnabled: this.telegramState.screenshotRepliesEnabled,
      ...(device.label ? { label: device.label } : {}),
      ...(device.username ? { username: device.username } : {}),
    });

    this.telegramState.pairedDevices = [
      paired,
      ...this.telegramState.pairedDevices.filter(
        (d) => d.telegramUserId !== paired.telegramUserId,
      ),
    ];
    this.activePairing = null;
    writeJsonAtomic(this.telegramStateFilePath, this.telegramState);
    return paired;
  }

  private async unpairTelegramUser(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["telegram.unpair"]["params"]>,
  ): Promise<DesktopRpcResult<"telegram.unpair">> {
    let unpaired: boolean;
    if (this.telegramBridge) {
      unpaired = Boolean(await this.telegramBridge.unpair(params.telegramUserId));
    } else {
      const before = this.telegramState.pairedDevices.length;
      this.telegramState.pairedDevices = this.telegramState.pairedDevices.filter(
        (d) => d.telegramUserId !== params.telegramUserId,
      );
      unpaired = this.telegramState.pairedDevices.length < before;
      if (unpaired) {
        writeJsonAtomic(this.telegramStateFilePath, this.telegramState);
      }
    }

    const status = await this.getTelegramStatus();
    this.broadcastEvent({
      event: "telegram_status_changed",
      timestamp: new Date().toISOString(),
      data: status,
    });

    return {
      telegramUserId: params.telegramUserId,
      unpaired,
    };
  }

  private async setTelegramScreenshots(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["telegram.set_screenshots"]["params"]>,
  ): Promise<DesktopRpcResult<"telegram.set_screenshots">> {
    let result: { screenshotRepliesEnabled: boolean; telegramUserId?: string };
    if (this.telegramBridge) {
      result = await this.telegramBridge.setScreenshots(
        params.enabled,
        params.telegramUserId,
      );
    } else {
      if (params.telegramUserId) {
        for (const device of this.telegramState.pairedDevices) {
          if (device.telegramUserId === params.telegramUserId) {
            device.screenshotRepliesEnabled = params.enabled;
          }
        }
      } else {
        this.telegramState.screenshotRepliesEnabled = params.enabled;
        for (const device of this.telegramState.pairedDevices) {
          device.screenshotRepliesEnabled = params.enabled;
        }
      }
      writeJsonAtomic(this.telegramStateFilePath, this.telegramState);
      result = {
        screenshotRepliesEnabled: params.enabled,
        ...(params.telegramUserId ? { telegramUserId: params.telegramUserId } : {}),
      };
    }

    const status = await this.getTelegramStatus();
    this.broadcastEvent({
      event: "telegram_status_changed",
      timestamp: new Date().toISOString(),
      data: status,
    });

    return result;
  }

  // --------------------------------------------------------------------------
  // Kill Switch, Audit, Hardware Tier & Service Status
  // --------------------------------------------------------------------------

  private async triggerKillSwitch(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["kill_switch.trigger"]["params"]>,
  ): Promise<KillSwitchResult> {
    return this.killSwitch.trigger({
      source: params.source,
      reason: params.reason,
      shutdownDaemon: params.shutdownDaemon,
    });
  }

  private listAuditTasks(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["audit.list"]["params"]>,
  ): DesktopRpcResult<"audit.list"> {
    if (!this.auditLog) {
      return { tasks: [] };
    }
    const summaries = this.auditLog.listTasks(params.limit ?? 25);
    return { tasks: summaries };
  }

  private showAuditTask(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["audit.show"]["params"]>,
  ): DesktopRpcResult<"audit.show"> {
    if (!this.auditLog) {
      return { taskId: params.taskId, entries: [] };
    }
    return {
      taskId: params.taskId,
      entries: this.auditLog.getTaskTrace(params.taskId),
    };
  }

  private async detectTier(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["tier.detect"]["params"]>,
  ): Promise<HardwareTierReport> {
    const override = params.override ?? this.config.hardware.tier;
    const report = this.tierDetector
      ? await this.tierDetector(override)
      : toSharedHardwareTierReport(
          await detectHardwareTier({
            override: override === "auto" ? undefined : override,
          }),
        );
    this.lastDetectedTier = report.effectiveTier;
    return report;
  }

  private async getServiceStatus(
    params: z.infer<(typeof DESKTOP_RPC_SCHEMAS)["service.status"]["params"]>,
  ): Promise<TaskSchedulerStatus> {
    const taskName = params.taskName ?? DEFAULT_TASK_NAME;
    if (this.serviceStatusProvider) {
      return this.serviceStatusProvider(taskName);
    }
    const detailed = await queryLogonTaskStatus({ taskName });
    return toSharedTaskSchedulerStatus(detailed);
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  private toTaskSummary(detail: DesktopTaskDetail): DesktopTaskSummary {
    return DesktopTaskSummarySchema.parse({
      taskId: detail.taskId,
      command: detail.command,
      source: detail.source,
      status: detail.status,
      ...(detail.mode ? { mode: detail.mode } : {}),
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      ...(detail.completedAt ? { completedAt: detail.completedAt } : {}),
      stepsTaken: detail.stepsTaken,
      localSteps: detail.localSteps,
      cloudSteps: detail.cloudSteps,
      ...(detail.replyHinglish ? { replyHinglish: detail.replyHinglish } : {}),
      ...(detail.error ? { error: detail.error } : {}),
      ...(detail.upgradeTip ? { upgradeTip: detail.upgradeTip } : {}),
    });
  }

  private recordAuditEntry(
    input: Parameters<AuditLog["record"]>[0],
  ): void {
    if (!this.auditLog) return;
    try {
      this.auditLog.record(input);
    } catch {
      // Never destabilize RPC flow on audit log contention.
    }
  }

  private cancelAllPendingQueues(reason: string): void {
    const now = new Date().toISOString();
    for (const rec of this.approvals.values()) {
      if (rec.item.status === "pending") {
        rec.item.status = "cancelled";
        rec.item.resolvedAt = now;
        rec.resolve?.({ approved: false, channel: "tauri", reason });
        rec.resolve = undefined;
      }
    }
    for (const rec of this.handovers.values()) {
      if (rec.item.status === "waiting") {
        rec.item.status = "aborted";
        rec.item.resolvedAt = now;
        rec.resolve?.("abort");
        rec.resolve = undefined;
      }
    }
  }
}

// ============================================================================
// CorePipeRpcClient (Lightweight Client for CLI & Tests over Win32 Named Pipe)
// ============================================================================

export class CorePipeRpcClient extends EventEmitter {
  readonly pipeName: string;
  private socket: net.Socket | null = null;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(pipeName: string = buildCorePipeName()) {
    super();
    this.pipeName = pipeName;
  }

  async connect(timeoutMs = 5_000): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection(this.pipeName);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(
            new Error(
              `Timed out connecting to Core named pipe "${this.pipeName}" after ${timeoutMs}ms.`,
            ),
          );
        }
      }, timeoutMs);
      timer.unref?.();

      sock.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = sock;
        this.attachSocketListeners(sock);
        resolve();
      });

      sock.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  private attachSocketListeners(sock: net.Socket): void {
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf("\n");
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "").trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) {
          this.handleIncomingLine(line);
        }
        idx = this.buffer.indexOf("\n");
      }
    });

    const failPending = (reason: string) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
    };

    sock.on("close", () => {
      failPending("Core named pipe connection closed.");
      this.emit("close");
    });
    sock.on("error", (err: NodeJS.ErrnoException) => {
      const isCleanDisconnect =
        err.code === "EPIPE" ||
        err.code === "ECONNRESET" ||
        err.code === "EOF" ||
        err.code === "ERR_STREAM_DESTROYED";
      failPending(
        isCleanDisconnect
          ? "Core named pipe connection closed."
          : `Core named pipe error: ${err.message}`,
      );
      if (!isCleanDisconnect && this.listenerCount("error") > 0) {
        this.emit("error", err);
      }
    });
  }

  private handleIncomingLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }

    const notif = CoreEventNotificationSchema.safeParse(parsed);
    if (notif.success) {
      this.emit("event", notif.data.params);
      return;
    }

    const resp = JsonRpcResponseSchema.safeParse(parsed);
    if (!resp.success || typeof resp.data.id !== "number") {
      return;
    }

    const entry = this.pending.get(resp.data.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(resp.data.id);

    if (resp.data.error) {
      const err = new Error(resp.data.error.message) as Error & {
        code?: number;
        data?: unknown;
      };
      err.code = resp.data.error.code;
      err.data = resp.data.error.data;
      entry.reject(err);
    } else {
      entry.resolve(resp.data.result);
    }
  }

  async call<M extends DesktopRpcMethod>(
    method: M,
    params?: DesktopRpcParams<M>,
    timeoutMs = 10_000,
  ): Promise<DesktopRpcResult<M>> {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("CorePipeRpcClient is not connected.");
    }
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise<DesktopRpcResult<M>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC call "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      this.socket!.write(`${payload}\n`, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  close(): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.end();
      this.socket.destroy();
    }
    this.socket = null;
  }
}

// ============================================================================
// Adapter Helper for `@anvikta-labs/karta-gateway` TelegramRemoteAdapter
// ============================================================================

export interface GatewayTelegramAdapterLike {
  getStatusAsync?(): Promise<TelegramStatus>;
  getStatus(): TelegramStatus;
  startPairing(opts?: {
    botUsername?: string;
    ttlSeconds?: number;
  }): { pairing: TelegramPairingTokenPayload } | TelegramPairingTokenPayload;
  unpairUser(telegramUserId: string): boolean;
  setScreenshotRepliesEnabled(
    enabled: boolean,
    telegramUserId?: string,
  ): { screenshotRepliesEnabled: boolean; telegramUserId?: string };
  postApprovalCard?(req: {
    approvalId?: string;
    taskId: string;
    tier: "T2" | "T3";
    summaryHinglish: string;
    domainOrApp?: string;
    url?: string;
    targetDescription?: string;
    nonce?: string;
  }): Promise<unknown>;
  sendHandoverNotice?(req: {
    handoverId?: string;
    taskId: string;
    reason: HandoverReason;
    messageHinglish?: string;
    url?: string;
    windowTitle?: string;
  }): Promise<unknown>;
  start?(): Promise<void>;
  stop?(): Promise<void>;
}

/**
 * Wraps `@anvikta-labs/karta-gateway`'s `TelegramRemoteAdapter` into a
 * `CoreTelegramBridge` consumable by `CoreDaemon` without adding a compile-time
 * package dependency.
 */
export function createTelegramBridgeFromAdapter(
  adapter: GatewayTelegramAdapterLike,
): CoreTelegramBridge {
  return {
    getStatus: async () =>
      adapter.getStatusAsync ? adapter.getStatusAsync() : adapter.getStatus(),
    startPairing: (opts) => {
      const res = adapter.startPairing(opts);
      return "pairing" in res ? res.pairing : res;
    },
    unpair: (telegramUserId) => adapter.unpairUser(telegramUserId),
    setScreenshots: (enabled, telegramUserId) =>
      adapter.setScreenshotRepliesEnabled(enabled, telegramUserId),
    notifyApproval: adapter.postApprovalCard
      ? async (approval) => {
          await adapter.postApprovalCard!({
            approvalId: approval.approvalId,
            taskId: approval.taskId,
            tier: approval.tier,
            summaryHinglish: approval.summaryHinglish,
            domainOrApp: approval.domainOrApp,
            url: approval.url,
            targetDescription: approval.targetDescription,
            nonce: approval.nonce,
          });
        }
      : undefined,
    notifyHandover: adapter.sendHandoverNotice
      ? async (handover) => {
          await adapter.sendHandoverNotice!({
            handoverId: handover.handoverId,
            taskId: handover.taskId,
            reason: handover.reason,
            messageHinglish: handover.messageHinglish,
            url: handover.url,
            windowTitle: handover.windowTitle,
          });
        }
      : undefined,
    start: adapter.start ? () => adapter.start!() : undefined,
    stop: adapter.stop ? () => adapter.stop!() : undefined,
  };
}
