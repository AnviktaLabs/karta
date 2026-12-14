import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DESKTOP_LOCKED_RPC_ERROR_CODE,
  JsonRpcResponseSchema,
  NativeHostHealthSchema,
  NativeHostRestartEventSchema,
  type JsonRpcRequest,
  type NativeHostHealth,
  type NativeHostRestartEvent,
  type NativeHostStatus,
  type PipeDaclVerificationResult,
} from "@anvikta-labs/karta-shared";
import {
  NativeJobObject,
  isNativeAddonAvailable,
  verifyPipeDaclCurrentUserOnly,
} from "./native-addon.js";

const MAX_RPC_LINE_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_LINES = 80;
const MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONSECUTIVE_CRASHES = 5;
const DEFAULT_BACKOFF_BASE_MS = 50;
const DEFAULT_MAX_BACKOFF_MS = 2_000;
const DEFAULT_STABLE_WINDOW_MS = 5_000;

// ============================================================================
// Errors
// ============================================================================

export interface NativeHostCrashInfo {
  previousPipe: string | null;
  previousPid: number | null;
  exitCode: number | null;
  signal: string | null;
  stderrTail: string;
  reason: string;
}

/**
 * Thrown to reject ONLY in-flight RPC calls when `karta-native-host.exe`
 * crashes, disconnects unexpectedly, or hangs past `requestTimeoutMs`.
 * Never crashes the Node core process.
 */
export class NativeHostCrashError extends Error {
  readonly previousPipe: string | null;
  readonly previousPid: number | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stderrTail: string;
  readonly reason: string;

  constructor(info: NativeHostCrashInfo) {
    const codePart =
      info.exitCode !== null ? ` (exitCode=${info.exitCode})` : "";
    const pipePart = info.previousPipe ? ` pipe=${info.previousPipe}` : "";
    super(`karta-native-host crashed${codePart}${pipePart}: ${info.reason}`);
    this.name = "NativeHostCrashError";
    this.previousPipe = info.previousPipe;
    this.previousPid = info.previousPid;
    this.exitCode = info.exitCode;
    this.signal = info.signal;
    this.stderrTail = info.stderrTail;
    this.reason = info.reason;
  }
}

/**
 * Thrown when `karta-native-host.exe` returns a JSON-RPC 2.0 error response.
 */
export class NativeHostRpcError extends Error {
  readonly code: number;
  readonly method: string;
  readonly data?: unknown;

  constructor(method: string, code: number, message: string, data?: unknown) {
    super(message);
    this.name = "NativeHostRpcError";
    this.method = method;
    this.code = code;
    this.data = data;
  }

  get isDesktopLocked(): boolean {
    return this.code === DESKTOP_LOCKED_RPC_ERROR_CODE;
  }
}

// ============================================================================
// Binary Resolution
// ============================================================================

function findWorkspaceRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    const hasCargo = fs.existsSync(path.join(current, "Cargo.toml"));
    const hasHost = fs.existsSync(path.join(current, "native", "host"));
    if (hasCargo && hasHost) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Auto-locates `karta-native-host.exe` checking explicit path, env var
 * `KARTA_NATIVE_HOST_PATH`, and workspace `target/{debug,release}` outputs.
 */
export function resolveNativeHostBinaryPath(explicitPath?: string): string {
  const candidates: string[] = [];
  const pushUnique = (candidate?: string | null) => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (!candidates.includes(resolved)) {
      candidates.push(resolved);
    }
  };

  pushUnique(explicitPath);
  pushUnique(process.env["KARTA_NATIVE_HOST_PATH"]);

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const roots = [
    findWorkspaceRoot(moduleDir),
    findWorkspaceRoot(process.cwd()),
    path.resolve(moduleDir, "..", "..", ".."),
    process.cwd(),
  ];

  const seenRoots = new Set<string>();
  for (const root of roots) {
    if (!root) continue;
    const norm = path.resolve(root);
    if (seenRoots.has(norm)) continue;
    seenRoots.add(norm);

    pushUnique(path.join(norm, "target", "release", "karta-native-host.exe"));
    pushUnique(path.join(norm, "target", "debug", "karta-native-host.exe"));
    pushUnique(
      path.join(norm, "karta", "target", "release", "karta-native-host.exe"),
    );
    pushUnique(
      path.join(norm, "karta", "target", "debug", "karta-native-host.exe"),
    );
  }

  const existing: Array<{ filePath: string; mtimeMs: number; priority: number }> =
    [];
  for (let i = 0; i < candidates.length; i += 1) {
    const filePath = candidates[i]!;
    if (!fs.existsSync(filePath)) continue;
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile()) {
        existing.push({ filePath, mtimeMs: stat.mtimeMs, priority: i });
      }
    } catch {
      // Ignore unreadable candidate.
    }
  }

  if (existing.length === 0) {
    throw new Error(
      `Could not locate karta-native-host.exe. Checked: ${candidates.join(", ")}`,
    );
  }

  if ((explicitPath || process.env["KARTA_NATIVE_HOST_PATH"]) && existing[0]?.priority === 0) {
    return existing[0].filePath;
  }

  // Pick the most recently built binary if both debug and release exist.
  existing.sort((a, b) => {
    if (Math.abs(b.mtimeMs - a.mtimeMs) > 500) {
      return b.mtimeMs - a.mtimeMs;
    }
    return a.priority - b.priority;
  });

  return existing[0]!.filePath;
}

// ============================================================================
// Client Options & Internal Generation State
// ============================================================================

export interface NativeHostClientOptions {
  /** Explicit path to `karta-native-host.exe`. Auto-located when omitted. */
  hostBinaryPath?: string;
  /** Optional path to `karta-native.node` for Job Object creation. */
  addonPath?: string;
  /** Vault namespace passed to `karta-native-host.exe --vault-namespace`. */
  vaultNamespace?: string;
  /** Enables `--allow-test-hooks` (`debug.crash`) ONLY for crash-recovery tests. Default: false. */
  allowTestHooks?: boolean;
  /** Extra CLI arguments appended when spawning the host (testing only). */
  extraArgs?: readonly string[];
  /** Timeout waiting for `KARTA_HOST_READY` + initial pipe connect (default: 10000 ms). */
  startupTimeoutMs?: number;
  /** Default per-RPC call timeout (default: 15000 ms). */
  requestTimeoutMs?: number;
  /** Enable automatic crash watchdog respawn (default: true). */
  autoRestart?: boolean;
  /** Maximum consecutive crashes before marking host `"failed"` (default: 5). */
  maxConsecutiveCrashes?: number;
  /** Initial backoff delay in ms before watchdog respawn (default: 50 ms). */
  restartBackoffBaseMs?: number;
  /** Cap for exponential backoff delay in ms (default: 2000 ms). */
  maxRestartBackoffMs?: number;
  /** Duration of healthy uptime after which consecutive crash count resets (default: 5000 ms). */
  stableWindowMs?: number;
  /** Whether to attach child PIDs to a Win32 `NativeJobObject` (default: true when addon available). */
  useJobObject?: boolean;
  /** Whether to verify the live kernel DACL is current-user-only before connecting (default: true when addon available). */
  verifyPipeDaclOnConnect?: boolean;
}

export interface NativeHostPingResult {
  ok: boolean;
  pid: number;
  pipe: string;
  uiaThreadMta: boolean;
  version?: string;
}

interface PendingRpcCall {
  id: number;
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: NodeJS.Timeout;
}

interface HostGeneration {
  generationId: number;
  pipeName: string;
  child: ChildProcess;
  pid: number;
  jobObject: NativeJobObject | null;
  socket: net.Socket | null;
  stderrLines: string[];
  stderrBytes: number;
  unexpectedStdout: string;
  readBuffer: Buffer;
  pending: Map<number, PendingRpcCall>;
  exited: boolean;
  exitCode: number | null;
  exitSignal: string | null;
  handledDown: boolean;
  exitResolve?: () => void;
  exitPromise: Promise<void>;
}

function sleepAbortable(ms: number, signal: { aborted: boolean }): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve();
    }, ms);
    timer.unref?.();
    const poll = setInterval(() => {
      if (signal.aborted) {
        clearTimeout(timer);
        clearInterval(poll);
        resolve();
      }
    }, 25);
    poll.unref?.();
  });
}

function connectNamedPipeWithRetry(
  pipeName: string,
  deadlineMs: number,
  isAborted: () => boolean,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let attempt = 0;

    const tryConnect = () => {
      if (isAborted()) {
        reject(new Error("Named pipe connection aborted."));
        return;
      }

      attempt += 1;
      const socket = net.connect(pipeName);

      const onConnect = () => {
        socket.removeListener("error", onError);
        resolve(socket);
      };

      const onError = (err: NodeJS.ErrnoException) => {
        socket.removeListener("connect", onConnect);
        socket.destroy();

        const retryable =
          err.code === "ENOENT" ||
          err.code === "EPIPE" ||
          err.code === "ECONNREFUSED" ||
          err.code === "EBUSY";

        if (retryable && Date.now() < deadlineMs && !isAborted()) {
          const delay = Math.min(100, 15 * attempt);
          const t = setTimeout(tryConnect, delay);
          t.unref?.();
          return;
        }

        reject(
          new Error(
            `Failed to connect to native host named pipe "${pipeName}": ${err.message}`,
          ),
        );
      };

      socket.once("connect", onConnect);
      socket.once("error", onError);
    };

    tryConnect();
  });
}

// ============================================================================
// NativeHostClient (§1.2, §1.3)
// ============================================================================

/**
 * Manages `karta-native-host.exe` over a per-launch, current-user DACL named
 * pipe (`\\.\pipe\karta-host-<uuid>`) with Win32 Job Object ownership
 * (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and automatic crash-recovery watchdog.
 *
 * Emits:
 * - `host_ready`: `{ pipeName, pid, uiaThreadMta, version }`
 * - `host_crashed`: `{ previousPipe, previousPid, exitCode, signal, stderrTail, reason, timestamp }`
 * - `host_restarted`: `NativeHostRestartEvent`
 * - `host_failed`: `{ reason, restartCount, consecutiveCrashCount, timestamp }`
 */
export class NativeHostClient extends EventEmitter {
  private readonly options: NativeHostClientOptions;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly autoRestart: boolean;
  private readonly maxConsecutiveCrashes: number;
  private readonly restartBackoffBaseMs: number;
  private readonly maxRestartBackoffMs: number;
  private readonly stableWindowMs: number;

  private status: NativeHostStatus = "stopped";
  private generationSeq = 0;
  private nextRequestId = 1;
  private activeGen: HostGeneration | null = null;
  private readonly inFlightGenerations = new Set<HostGeneration>();
  private previousPipe: string | null = null;
  private stopping = false;
  private stopSignal = { aborted: false };
  private startPromise: Promise<void> | null = null;
  private recoveryPromise: Promise<void> | null = null;
  private stableTimer: NodeJS.Timeout | null = null;

  private uiaThreadMta = false;
  private restartCount = 0;
  private consecutiveCrashCount = 0;
  private startedAt: string | null = null;
  private lastPingAt: string | null = null;
  private lastError: string | null = null;
  private hostVersion: string | undefined;
  private lastStderrTail = "";
  private lastPipeDaclVerification: PipeDaclVerificationResult | null = null;
  private readonly pipeDaclHistory: PipeDaclVerificationResult[] = [];
  private readonly registeredRedactionKeys = new Set<string>();

  constructor(options: NativeHostClientOptions = {}) {
    super();
    this.options = options;
    this.startupTimeoutMs =
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.autoRestart = options.autoRestart ?? true;
    this.maxConsecutiveCrashes = Math.max(
      1,
      options.maxConsecutiveCrashes ?? DEFAULT_MAX_CONSECUTIVE_CRASHES,
    );
    this.restartBackoffBaseMs = Math.max(
      10,
      options.restartBackoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
    );
    this.maxRestartBackoffMs = Math.max(
      this.restartBackoffBaseMs,
      options.maxRestartBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    );
    this.stableWindowMs = Math.max(
      250,
      options.stableWindowMs ?? DEFAULT_STABLE_WINDOW_MS,
    );
  }

  /**
   * Starts `karta-native-host.exe` on a fresh per-launch named pipe, assigns it
   * to a `KILL_ON_JOB_CLOSE` Job Object, waits for `KARTA_HOST_READY`, connects,
   * and validates `host.ping`.
   */
  async start(): Promise<void> {
    if (this.status === "ready" && this.activeGen?.socket && !this.activeGen.exited) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.recoveryPromise) {
      return this.recoveryPromise;
    }

    this.stopping = false;
    this.stopSignal = { aborted: false };
    this.status = "starting";
    this.lastError = null;

    this.startPromise = (async () => {
      let gen: HostGeneration | null = null;
      try {
        gen = await this.spawnAndConnectGeneration();
        if (this.stopping) {
          throw new Error("NativeHostClient stopped during startup.");
        }

        const ping = await this.sendRpcOnGeneration<NativeHostPingResult>(
          gen,
          "host.ping",
          undefined,
          this.startupTimeoutMs,
        );
        if (this.stopping) {
          throw new Error("NativeHostClient stopped during startup ping.");
        }
        this.uiaThreadMta = Boolean(ping?.uiaThreadMta);
        this.hostVersion = ping?.version;
        this.lastPingAt = new Date().toISOString();

        await this.replayRedactionKeysOnGeneration(gen);
        if (this.stopping) {
          throw new Error("NativeHostClient stopped before becoming ready.");
        }

        this.inFlightGenerations.delete(gen);
        this.activeGen = gen;
        this.previousPipe = gen.pipeName;
        this.startedAt = new Date().toISOString();
        this.status = "ready";
        this.consecutiveCrashCount = 0;
        this.attachLiveCrashWatchers(gen);
        this.scheduleStableReset(gen.generationId);

        this.emit("host_ready", {
          pipeName: gen.pipeName,
          pid: gen.pid,
          uiaThreadMta: this.uiaThreadMta,
          version: this.hostVersion,
        });
      } catch (error) {
        if (gen && this.activeGen !== gen) {
          this.forceTeardownGeneration(
            gen,
            error instanceof Error ? error : new Error(String(error)),
            1,
          );
        }
        const msg = error instanceof Error ? error.message : String(error);
        this.lastError = this.stopping ? null : msg;
        this.status = this.stopping ? "stopped" : "failed";
        throw error;
      } finally {
        if (gen && this.activeGen !== gen) {
          this.inFlightGenerations.delete(gen);
        }
        this.startPromise = null;
      }
    })();

    return this.startPromise;
  }

  /**
   * Gracefully shuts down `karta-native-host.exe` (`host.shutdown`), closes the
   * named pipe, and terminates + closes the Win32 Job Object -> 0 orphan processes.
   * Safe to call even while `start()` or watchdog recovery is mid-handshake.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.stopSignal.aborted = true;
    this.clearStableTimer();

    const exitPromises: Promise<void>[] = [];

    const teardownActive = async (graceful: boolean) => {
      const gen = this.activeGen;
      this.activeGen = null;
      if (!gen) return;

      gen.handledDown = true;
      this.inFlightGenerations.delete(gen);

      if (graceful && gen.socket && !gen.socket.destroyed && !gen.exited) {
        try {
          await this.sendRpcOnGeneration(gen, "host.shutdown", undefined, 1_500);
        } catch {
          // Best-effort graceful shutdown before Job Object termination.
        }
      }

      this.rejectAllPending(
        gen,
        new Error("NativeHostClient stopped before RPC completed."),
      );

      if (gen.socket) {
        try {
          gen.socket.end();
          gen.socket.destroy();
        } catch {
          // Ignore socket cleanup errors.
        }
        gen.socket = null;
      }

      if (!gen.exited) {
        await Promise.race([
          gen.exitPromise,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 1_200);
            t.unref?.();
          }),
        ]);
      }

      this.cleanupGenerationProcess(gen, 0);
      exitPromises.push(gen.exitPromise);
    };

    const abortInFlight = () => {
      for (const pendingGen of [...this.inFlightGenerations]) {
        this.forceTeardownGeneration(
          pendingGen,
          new Error("NativeHostClient stopped during startup or recovery."),
          1,
        );
        exitPromises.push(pendingGen.exitPromise);
      }
    };

    await teardownActive(true);
    abortInFlight();

    if (this.startPromise) {
      await this.startPromise.catch(() => {});
      this.startPromise = null;
    }

    if (this.recoveryPromise) {
      await this.recoveryPromise.catch(() => {});
      this.recoveryPromise = null;
    }

    // Re-check in case any in-flight handshake finished transitioning concurrently.
    await teardownActive(false);
    abortInFlight();

    if (exitPromises.length > 0) {
      await Promise.race([
        Promise.all(exitPromises),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1_500);
          t.unref?.();
        }),
      ]);
    }

    this.status = "stopped";
  }

  /**
   * Sends a JSON-RPC 2.0 request to the active `karta-native-host.exe`.
   * If a watchdog restart is currently in progress, waits for recovery to
   * complete and executes on the brand-new pipe transparently.
   */
  async call<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<TResult> {
    if (this.stopping) {
      throw new Error(
        `Cannot call "${method}": NativeHostClient has been stopped.`,
      );
    }

    if (this.recoveryPromise) {
      await this.recoveryPromise;
    } else if (this.startPromise) {
      await this.startPromise;
    }

    const gen = this.activeGen;
    if (!gen || !gen.socket || gen.socket.destroyed || gen.exited) {
      throw new Error(
        `Cannot call "${method}": karta-native-host is not ready (status=${this.status}).`,
      );
    }

    const timeoutMs = opts?.timeoutMs ?? this.requestTimeoutMs;
    const result = await this.sendRpcOnGeneration<TResult>(
      gen,
      method,
      params,
      timeoutMs,
    );

    if (method !== "debug.crash") {
      this.consecutiveCrashCount = 0;
    }

    return result;
  }

  /**
   * Sends `host.ping` and updates health telemetry.
   */
  async ping(timeoutMs?: number): Promise<NativeHostPingResult> {
    const res = await this.call<NativeHostPingResult>(
      "host.ping",
      undefined,
      timeoutMs ? { timeoutMs } : undefined,
    );
    this.uiaThreadMta = Boolean(res?.uiaThreadMta);
    this.hostVersion = res?.version ?? this.hostVersion;
    this.lastPingAt = new Date().toISOString();
    return res;
  }

  /**
   * Registers a vault key name for inside-Rust redaction on the native host
   * (zero raw secret crosses IPC). Automatically re-registered after every
   * watchdog restart.
   */
  async registerRedactionKey(key: string): Promise<void> {
    const cleanKey = key.trim();
    if (!cleanKey) return;
    this.registeredRedactionKeys.add(cleanKey);

    if (this.status === "ready" || this.recoveryPromise) {
      await this.call("vault.register_redaction_key", {
        key: cleanKey,
        ...(this.options.vaultNamespace?.trim()
          ? { namespace: this.options.vaultNamespace.trim() }
          : {}),
      });
    }
  }

  /**
   * Tracks a key name locally (without an extra RPC) when the host itself just
   * registered it during `uia.type`, so future watchdog restarts replay it.
   */
  trackRedactionKey(key: string): void {
    const cleanKey = key.trim();
    if (cleanKey) {
      this.registeredRedactionKeys.add(cleanKey);
    }
  }

  getRegisteredRedactionKeys(): string[] {
    return [...this.registeredRedactionKeys].sort();
  }

  /**
   * Triggers a real crash in `karta-native-host.exe` via `debug.crash`.
   * Only works when the host was started with `allowTestHooks: true`.
   */
  async triggerTestCrash(): Promise<never> {
    await this.call("debug.crash", undefined, { timeoutMs: 5_000 });
    throw new Error("Expected debug.crash to terminate native host.");
  }

  /**
   * Waits until the host finishes starting or recovering after a crash.
   */
  async waitUntilReady(timeoutMs = this.startupTimeoutMs * 2): Promise<void> {
    if (this.status === "ready" && this.activeGen && !this.activeGen.exited) {
      return;
    }
    if (this.recoveryPromise) {
      await this.recoveryPromise;
      return;
    }
    if (this.startPromise) {
      await this.startPromise;
      return;
    }
    if (this.status === "failed") {
      throw new Error(
        `NativeHostClient is in failed state: ${this.lastError ?? "unknown error"}`,
      );
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for karta-native-host to become ready (status=${this.status}).`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      const onReady = () => {
        cleanup();
        resolve();
      };
      const onFailed = (evt: { reason?: string }) => {
        cleanup();
        reject(
          new Error(
            `karta-native-host failed to recover: ${evt?.reason ?? "unknown"}`,
          ),
        );
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.off("host_ready", onReady);
        this.off("host_failed", onFailed);
      };

      this.once("host_ready", onReady);
      this.once("host_failed", onFailed);
    });
  }

  getPipeName(): string | null {
    return this.activeGen?.pipeName ?? null;
  }

  getPid(): number | null {
    return this.activeGen?.pid ?? null;
  }

  getStderrTail(): string {
    if (this.activeGen) {
      return this.activeGen.stderrLines.join("\n");
    }
    return this.lastStderrTail;
  }

  getUnexpectedStdout(): string {
    return this.activeGen?.unexpectedStdout ?? "";
  }

  /**
   * Returns the most recent live kernel DACL verification for the host's named pipe.
   */
  getLastPipeDaclVerification(): PipeDaclVerificationResult | null {
    return this.lastPipeDaclVerification;
  }

  /**
   * Returns all pipe DACL verification results recorded across initial start
   * and watchdog restarts (proving both old and new pipes were current-user-only).
   */
  getPipeDaclVerifications(): PipeDaclVerificationResult[] {
    return [...this.pipeDaclHistory];
  }

  getHealth(): NativeHostHealth {
    const gen = this.activeGen;
    const connected = Boolean(
      this.status === "ready" &&
        gen &&
        !gen.exited &&
        gen.socket &&
        !gen.socket.destroyed,
    );

    return NativeHostHealthSchema.parse({
      status: this.status,
      connected,
      pid: gen && !gen.exited ? gen.pid : null,
      pipeName: gen && !gen.exited ? gen.pipeName : null,
      uiaThreadMta: this.uiaThreadMta,
      restartCount: this.restartCount,
      consecutiveCrashCount: this.consecutiveCrashCount,
      startedAt: this.startedAt,
      lastPingAt: this.lastPingAt,
      lastError: this.lastError,
      version: this.hostVersion,
    });
  }

  // --------------------------------------------------------------------------
  // Internal Process Spawn, Framing & Watchdog Recovery
  // --------------------------------------------------------------------------

  private allocateFreshPipeName(): string {
    let pipeName = `\\\\.\\pipe\\karta-host-${randomUUID()}`;
    while (pipeName === this.previousPipe) {
      pipeName = `\\\\.\\pipe\\karta-host-${randomUUID()}`;
    }
    return pipeName;
  }

  private attachJobObjectToChild(
    child: ChildProcess,
    pid: number,
  ): NativeJobObject | null {
    const shouldUseJobObject =
      this.options.useJobObject ?? isNativeAddonAvailable(this.options.addonPath);
    if (!shouldUseJobObject) return null;

    let jobObject: NativeJobObject | null = null;
    try {
      jobObject = NativeJobObject.create({ addonPath: this.options.addonPath });
      jobObject.assignPid(pid);
      return jobObject;
    } catch (error) {
      if (jobObject) {
        try {
          jobObject.close();
        } catch {
          // Ignore cleanup failure.
        }
      }
      // Only treat Job Object failure as fatal if child didn't already exit.
      if (child.exitCode === null) {
        try {
          child.kill();
        } catch {
          // Ignore.
        }
        throw error;
      }
      return null;
    }
  }

  private waitForHostReadySignal(
    gen: HostGeneration,
    binaryPath: string,
    pipeName: string,
  ): Promise<void> {
    const { child } = gen;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let partialLine = "";

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off("exit", onEarlyExit);
        child.off("error", onSpawnError);
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(() => {
        finish(
          new Error(
            `Timed out after ${this.startupTimeoutMs}ms waiting for KARTA_HOST_READY from "${binaryPath}" (pipe=${pipeName}). stderr: ${gen.stderrLines.join(" | ")}`,
          ),
        );
      }, this.startupTimeoutMs);
      timer.unref?.();

      const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
        finish(
          new Error(
            `karta-native-host.exe exited before KARTA_HOST_READY (code=${code}, signal=${signal}). stderr: ${gen.stderrLines.join(" | ")}`,
          ),
        );
      };

      const onSpawnError = (err: Error) => {
        finish(
          new Error(
            `Failed to start karta-native-host.exe ("${binaryPath}"): ${err.message}`,
          ),
        );
      };

      child.once("exit", onEarlyExit);
      child.once("error", onSpawnError);

      child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        partialLine += text;
        const lines = partialLine.split(/\r?\n/);
        partialLine = lines.pop() ?? "";
        for (const line of lines) {
          this.appendStderrLine(gen, line);
          if (!settled && line.includes("KARTA_HOST_READY")) {
            finish();
          }
        }
        if (!settled && partialLine.includes("KARTA_HOST_READY")) {
          this.appendStderrLine(gen, partialLine);
          partialLine = "";
          finish();
        }
      });
    });
  }

  private async spawnAndConnectGeneration(): Promise<HostGeneration> {
    const binaryPath = resolveNativeHostBinaryPath(this.options.hostBinaryPath);
    const pipeName = this.allocateFreshPipeName();
    const args: string[] = ["--pipe", pipeName];

    if (this.options.vaultNamespace?.trim()) {
      args.push("--vault-namespace", this.options.vaultNamespace.trim());
    }
    if (this.options.allowTestHooks === true) {
      args.push("--allow-test-hooks");
    }
    if (this.options.extraArgs?.length) {
      args.push(...this.options.extraArgs);
    }

    const child = spawn(binaryPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    if (!child.pid) {
      throw new Error(
        `Failed to spawn karta-native-host.exe at "${binaryPath}" (no PID returned).`,
      );
    }

    const pid = child.pid;
    const jobObject = this.attachJobObjectToChild(child, pid);

    let exitResolve!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      exitResolve = resolve;
    });

    const generationId = ++this.generationSeq;
    const gen: HostGeneration = {
      generationId,
      pipeName,
      child,
      pid,
      jobObject,
      socket: null,
      stderrLines: [],
      stderrBytes: 0,
      unexpectedStdout: "",
      readBuffer: Buffer.alloc(0),
      pending: new Map(),
      exited: false,
      exitCode: null,
      exitSignal: null,
      handledDown: false,
      exitResolve,
      exitPromise,
    };

    this.inFlightGenerations.add(gen);

    child.once("exit", (code, signal) => {
      gen.exited = true;
      gen.exitCode = code;
      gen.exitSignal = signal;
      this.lastStderrTail = gen.stderrLines.join("\n");
      gen.exitResolve?.();
    });

    if (this.stopping) {
      this.forceTeardownGeneration(
        gen,
        new Error("NativeHostClient stopped while spawning host."),
        1,
      );
      throw new Error("NativeHostClient stopped while spawning host.");
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (gen.unexpectedStdout.length < 4096) {
        gen.unexpectedStdout += text.slice(0, 4096 - gen.unexpectedStdout.length);
      }
    });

    const deadlineMs = Date.now() + this.startupTimeoutMs;

    try {
      await this.waitForHostReadySignal(gen, binaryPath, pipeName);
    } catch (error) {
      this.inFlightGenerations.delete(gen);
      this.cleanupGenerationProcess(gen, 1);
      throw error;
    }

    try {
      if (this.stopping) {
        throw new Error("NativeHostClient stopped before pipe connection.");
      }

      const shouldVerifyDacl =
        this.options.verifyPipeDaclOnConnect ??
        isNativeAddonAvailable(this.options.addonPath);
      if (shouldVerifyDacl) {
        const dacl = await this.verifyPipeDaclWithRetry(
          pipeName,
          Math.min(deadlineMs, Date.now() + 2_000),
          () => this.stopping || gen.exited,
        );
        this.lastPipeDaclVerification = dacl;
        this.pipeDaclHistory.push(dacl);
        if (!dacl.currentUserOnly || dacl.daclProtected === false) {
          throw new Error(
            `Refused insecure native host named pipe "${pipeName}": DACL is not strictly protected current-user-only (currentUserOnly=${dacl.currentUserOnly}, daclProtected=${dacl.daclProtected}, sddl=${dacl.sddl ?? "unknown"}).`,
          );
        }
      }

      const socket = await connectNamedPipeWithRetry(
        pipeName,
        Math.max(deadlineMs, Date.now() + 2_000),
        () => this.stopping || gen.exited,
      );
      if (this.stopping) {
        socket.destroy();
        throw new Error("NativeHostClient stopped during pipe connection.");
      }
      gen.socket = socket;
      this.attachSocketReader(gen, socket);
      return gen;
    } catch (error) {
      this.forceTeardownGeneration(
        gen,
        error instanceof Error ? error : new Error(String(error)),
        1,
      );
      throw error;
    }
  }

  private appendStderrLine(gen: HostGeneration, line: string): void {
    const trimmed = line.trimEnd();
    if (!trimmed) return;
    gen.stderrLines.push(trimmed);
    gen.stderrBytes += trimmed.length + 1;
    while (
      gen.stderrLines.length > MAX_STDERR_LINES ||
      gen.stderrBytes > MAX_STDERR_BYTES
    ) {
      const removed = gen.stderrLines.shift();
      if (removed === undefined) break;
      gen.stderrBytes = Math.max(0, gen.stderrBytes - (removed.length + 1));
    }
    this.lastStderrTail = gen.stderrLines.join("\n");
  }

  private attachSocketReader(gen: HostGeneration, socket: net.Socket): void {
    // Always keep an error listener attached so transient pipe breaks during
    // startup handshake can never surface as an uncaught Node EventEmitter error.
    socket.on("error", (err: Error) => {
      this.appendStderrLine(gen, `[pipe-error] ${err.message}`);
      if (this.activeGen === gen) {
        this.handleGenerationDown(
          gen,
          `Native host named pipe error: ${err.message}`,
        );
      } else {
        this.rejectAllPending(
          gen,
          new NativeHostCrashError({
            previousPipe: gen.pipeName,
            previousPid: gen.pid,
            exitCode: gen.exitCode,
            signal: gen.exitSignal,
            stderrTail: gen.stderrLines.join("\n"),
            reason: `Native host named pipe error during handshake: ${err.message}`,
          }),
        );
      }
    });

    socket.on("data", (chunk: Buffer) => {
      gen.readBuffer =
        gen.readBuffer.length === 0
          ? chunk
          : Buffer.concat([gen.readBuffer, chunk]);

      if (gen.readBuffer.length > MAX_RPC_LINE_BYTES) {
        gen.readBuffer = Buffer.alloc(0);
        this.handleGenerationDown(
          gen,
          `Native host response exceeded max frame size (${MAX_RPC_LINE_BYTES} bytes).`,
        );
        return;
      }

      let newlineIdx: number;
      while ((newlineIdx = gen.readBuffer.indexOf(0x0a)) !== -1) {
        const lineBuf = gen.readBuffer.subarray(0, newlineIdx);
        gen.readBuffer = gen.readBuffer.subarray(newlineIdx + 1);
        const lineStr = lineBuf.toString("utf8").trim();
        if (!lineStr) continue;
        this.handleRpcResponseLine(gen, lineStr);
      }
    });
  }

  private handleRpcResponseLine(gen: HostGeneration, line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }

    const parsed = JsonRpcResponseSchema.safeParse(raw);
    if (!parsed.success) {
      return;
    }

    const response = parsed.data;
    if (typeof response.id !== "number") {
      return;
    }

    const pending = gen.pending.get(response.id);
    if (!pending) return;

    gen.pending.delete(response.id);
    clearTimeout(pending.timer);

    if (response.error) {
      pending.reject(
        new NativeHostRpcError(
          pending.method,
          response.error.code,
          response.error.message,
          response.error.data,
        ),
      );
      return;
    }

    pending.resolve(response.result);
  }

  private sendRpcOnGeneration<TResult = unknown>(
    gen: HostGeneration,
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<TResult> {
    const socket = gen.socket;
    if (!socket || socket.destroyed || gen.exited) {
      return Promise.reject(
        new NativeHostCrashError({
          previousPipe: gen.pipeName,
          previousPid: gen.pid,
          exitCode: gen.exitCode,
          signal: gen.exitSignal,
          stderrTail: gen.stderrLines.join("\n"),
          reason: `Named pipe is closed before sending "${method}".`,
        }),
      );
    }

    const id = this.nextRequestId++;
    const request: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    const payload = `${JSON.stringify(request)}\n`;

    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        gen.pending.delete(id);
        const crashErr = new NativeHostCrashError({
          previousPipe: gen.pipeName,
          previousPid: gen.pid,
          exitCode: gen.exitCode,
          signal: gen.exitSignal,
          stderrTail: gen.stderrLines.join("\n"),
          reason: `RPC timeout after ${timeoutMs}ms on method "${method}".`,
        });
        reject(crashErr);

        if (this.activeGen === gen && !this.stopping && method !== "host.shutdown") {
          this.handleGenerationDown(
            gen,
            `RPC timeout after ${timeoutMs}ms on method "${method}".`,
          );
        }
      }, timeoutMs);
      timer.unref?.();

      gen.pending.set(id, {
        id,
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      socket.write(payload, "utf8", (err) => {
        if (!err) return;
        const entry = gen.pending.get(id);
        if (!entry) return;
        gen.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(
          new NativeHostCrashError({
            previousPipe: gen.pipeName,
            previousPid: gen.pid,
            exitCode: gen.exitCode,
            signal: gen.exitSignal,
            stderrTail: gen.stderrLines.join("\n"),
            reason: `Failed to write "${method}" to named pipe: ${err.message}`,
          }),
        );
      });
    });
  }

  private attachLiveCrashWatchers(gen: HostGeneration): void {
    const onChildExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      this.handleGenerationDown(
        gen,
        `Native host exited unexpectedly (code=${code}, signal=${signal}).`,
      );
    };

    const onSocketClose = () => {
      this.handleGenerationDown(gen, "Native host named pipe closed unexpectedly.");
    };

    gen.child.once("exit", onChildExit);
    gen.socket?.once("close", onSocketClose);
  }

  private handleGenerationDown(gen: HostGeneration, reason: string): void {
    if (this.stopping || gen.handledDown) {
      return;
    }
    if (this.activeGen && this.activeGen.generationId !== gen.generationId) {
      return;
    }

    gen.handledDown = true;
    this.clearStableTimer();
    this.activeGen = null;
    this.status = this.autoRestart ? "restarting" : "crashed";
    this.lastError = reason;

    // Wait briefly if pipe closed right before the child exit event delivers exitCode.
    const finalizeDownAndRecover = async () => {
      if (!gen.exited) {
        await Promise.race([
          gen.exitPromise,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 150);
            t.unref?.();
          }),
        ]);
      }

      const crashInfo: NativeHostCrashInfo = {
        previousPipe: gen.pipeName,
        previousPid: gen.pid,
        exitCode: gen.exitCode,
        signal: gen.exitSignal,
        stderrTail: gen.stderrLines.join("\n"),
        reason,
      };

      // Reject ONLY in-flight RPC calls for the crashed generation.
      this.rejectAllPending(gen, new NativeHostCrashError(crashInfo));

      // Destroy socket and terminate/close old Job Object so 0 orphans remain.
      if (gen.socket) {
        try {
          gen.socket.destroy();
        } catch {
          // Ignore.
        }
        gen.socket = null;
      }
      this.cleanupGenerationProcess(gen, 1);

      this.emit("host_crashed", {
        ...crashInfo,
        timestamp: new Date().toISOString(),
      });

      if (!this.autoRestart || this.stopping) {
        this.status = this.stopping ? "stopped" : "crashed";
        return;
      }

      await this.runWatchdogRecovery(crashInfo);
    };

    const promise = finalizeDownAndRecover();
    this.recoveryPromise = promise;
    // Prevent unhandled rejections if a permanently broken binary fails recovery
    // when no caller is currently awaiting `call()`.
    promise.catch(() => {}).finally(() => {
      if (this.recoveryPromise === promise) {
        this.recoveryPromise = null;
      }
    });
  }

  private async runWatchdogRecovery(
    initialCrash: NativeHostCrashInfo,
  ): Promise<void> {
    let lastCrash = initialCrash;

    while (!this.stopping) {
      this.consecutiveCrashCount += 1;
      if (this.consecutiveCrashCount > this.maxConsecutiveCrashes) {
        const failReason = `Exceeded max consecutive native host crashes (${this.maxConsecutiveCrashes}): ${lastCrash.reason}`;
        this.status = "failed";
        this.lastError = failReason;
        this.emit("host_failed", {
          reason: failReason,
          restartCount: this.restartCount,
          consecutiveCrashCount: this.consecutiveCrashCount,
          timestamp: new Date().toISOString(),
        });
        throw new Error(failReason);
      }

      const delayMs = Math.min(
        this.maxRestartBackoffMs,
        this.restartBackoffBaseMs * 2 ** (this.consecutiveCrashCount - 1),
      );
      await sleepAbortable(delayMs, this.stopSignal);
      if (this.stopping) {
        return;
      }

      let newGen: HostGeneration | null = null;
      try {
        newGen = await this.spawnAndConnectGeneration();
        if (this.stopping) {
          throw new Error("NativeHostClient stopped during watchdog recovery.");
        }
        if (newGen.pipeName === lastCrash.previousPipe) {
          throw new Error(
            "Watchdog invariant violation: respawned native host reused previous pipe name.",
          );
        }

        const ping = await this.sendRpcOnGeneration<NativeHostPingResult>(
          newGen,
          "host.ping",
          undefined,
          this.startupTimeoutMs,
        );
        if (this.stopping) {
          throw new Error("NativeHostClient stopped during recovery ping.");
        }
        this.uiaThreadMta = Boolean(ping?.uiaThreadMta);
        this.hostVersion = ping?.version ?? this.hostVersion;
        this.lastPingAt = new Date().toISOString();

        await this.replayRedactionKeysOnGeneration(newGen);
        if (this.stopping) {
          throw new Error("NativeHostClient stopped before recovery committed.");
        }

        this.inFlightGenerations.delete(newGen);
        this.activeGen = newGen;
        this.previousPipe = newGen.pipeName;
        this.startedAt = new Date().toISOString();
        this.restartCount += 1;
        this.status = "ready";
        this.lastError = null;

        this.attachLiveCrashWatchers(newGen);
        this.scheduleStableReset(newGen.generationId);

        const restartEvent: NativeHostRestartEvent =
          NativeHostRestartEventSchema.parse({
            previousPipe: lastCrash.previousPipe,
            newPipe: newGen.pipeName,
            previousPid: lastCrash.previousPid,
            newPid: newGen.pid,
            restartCount: this.restartCount,
            reason: lastCrash.reason,
            exitCode: lastCrash.exitCode,
            stderrTail: lastCrash.stderrTail,
            timestamp: new Date().toISOString(),
          });

        this.emit("host_restarted", restartEvent);
        this.emit("host_ready", {
          pipeName: newGen.pipeName,
          pid: newGen.pid,
          uiaThreadMta: this.uiaThreadMta,
          version: this.hostVersion,
        });
        return;
      } catch (error) {
        if (newGen && this.activeGen !== newGen) {
          this.forceTeardownGeneration(
            newGen,
            error instanceof Error ? error : new Error(String(error)),
            1,
          );
        }
        if (this.stopping) {
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        this.lastError = msg;
        lastCrash = {
          ...lastCrash,
          reason: msg,
          stderrTail: this.lastStderrTail,
        };
      }
    }
  }

  private async verifyPipeDaclWithRetry(
    pipeName: string,
    deadlineMs: number,
    isAborted: () => boolean,
  ): Promise<PipeDaclVerificationResult> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      if (isAborted()) {
        throw new Error("Pipe DACL verification aborted.");
      }
      try {
        return verifyPipeDaclCurrentUserOnly(pipeName, this.options.addonPath);
      } catch (error) {
        lastError = error;
        const msg = error instanceof Error ? error.message : String(error);
        const retryable =
          msg.includes("231") ||
          msg.includes("BUSY") ||
          msg.includes("busy") ||
          msg.includes("2)");
        if (!retryable || Date.now() >= deadlineMs) {
          throw error;
        }
        await new Promise((r) => {
          const t = setTimeout(r, Math.min(80, attempt * 15));
          t.unref?.();
        });
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`Pipe DACL verification failed for "${pipeName}".`);
  }

  private async replayRedactionKeysOnGeneration(
    gen: HostGeneration,
  ): Promise<void> {
    for (const key of this.registeredRedactionKeys) {
      await this.sendRpcOnGeneration(
        gen,
        "vault.register_redaction_key",
        {
          key,
          ...(this.options.vaultNamespace?.trim()
            ? { namespace: this.options.vaultNamespace.trim() }
            : {}),
        },
        this.startupTimeoutMs,
      );
    }
  }

  private rejectAllPending(gen: HostGeneration, error: Error): void {
    for (const pending of gen.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    gen.pending.clear();
  }

  private forceTeardownGeneration(
    gen: HostGeneration,
    error: Error,
    exitCode: number,
  ): void {
    gen.handledDown = true;
    this.inFlightGenerations.delete(gen);
    this.rejectAllPending(gen, error);
    if (gen.socket) {
      try {
        gen.socket.destroy();
      } catch {
        // Ignore socket destroy error.
      }
      gen.socket = null;
    }
    this.cleanupGenerationProcess(gen, exitCode);
  }

  private cleanupGenerationProcess(gen: HostGeneration, exitCode: number): void {
    if (gen.jobObject) {
      try {
        if (!gen.exited) {
          gen.jobObject.terminate(exitCode);
        }
      } catch {
        // Process may already have terminated.
      }
      try {
        gen.jobObject.close();
      } catch {
        // Ignore double-close.
      }
      gen.jobObject = null;
    }

    if (!gen.exited) {
      try {
        gen.child.kill();
      } catch {
        // Ignore if already dead.
      }
    }
  }

  private scheduleStableReset(generationId: number): void {
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      if (this.activeGen?.generationId === generationId && this.status === "ready") {
        this.consecutiveCrashCount = 0;
      }
    }, this.stableWindowMs);
    this.stableTimer.unref?.();
  }

  private clearStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }
}
