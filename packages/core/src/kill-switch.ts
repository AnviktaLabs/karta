import { EventEmitter } from "node:events";
import {
  DEFAULT_STOP_EVENT_NAME,
  KILL_SWITCH_HARD_TIMEOUT_MS,
  KillSwitchResultSchema,
  type KillSwitchResult,
  type KillSwitchSource,
  type PipeDaclVerificationResult,
} from "@anvikta-labs/karta-shared";
import {
  NativeJobObject,
  NativeStopEvent,
  createStopEvent,
  isNativeAddonAvailable,
  isProcessAlive,
  signalStopEvent,
  terminateProcessByPid,
  waitForProcessExit,
  type RawNativeAddon,
} from "@anvikta-labs/karta-drivers";
import { isKillSwitchPhrase } from "@anvikta-labs/karta-voice-nlu";

export interface TrackedChildProcess {
  pid: number;
  label: string;
  assignedAt: string;
}

export interface CoreKillSwitchOptions {
  /** Named Win32 stop event (`Local\karta-stop-<id>`). Defaults to `Local\karta-stop-default`. */
  stopEventName?: string;
  /** Polling interval for the named stop event in ms (default: 25ms, zero-blocking wait(0)). */
  pollIntervalMs?: number;
  /** Graceful cleanup time budget in ms (must stay < 2000ms per §1.3; default: 1400ms). */
  gracefulBudgetMs?: number;
  /** Optional explicit native addon path or mock override (for tests). */
  addonPath?: string;
  addon?: RawNativeAddon;
  /** Optional pre-created Job Object (mainly for tests). */
  jobObject?: NativeJobObject | null;
  /** Whether to create the Win32 named stop event (default: true when native addon available). */
  enableStopEvent?: boolean;
  /** Whether to create the owned Win32 Job Object (default: true when native addon available). */
  enableJobObject?: boolean;
  /** Callback invoked when a shutdown-scoped kill switch triggers (e.g. named stop event or shutdownDaemon). */
  onShutdownRequested?: (result: KillSwitchResult) => Promise<void> | void;
}

export interface TriggerKillSwitchOptions {
  source?: KillSwitchSource;
  reason?: string;
  /**
   * When `true` (default for `"stop_event"`), closes the Job Object permanently
   * and invokes `onShutdownRequested`. When `false`, terminates & closes the
   * current Job Object (leaving 0 orphans) and recreates a fresh Job Object so
   * the daemon can accept subsequent tasks.
   */
  shutdownDaemon?: boolean;
}

export interface TwoStageKillSwitchOptions {
  stopEventName: string;
  targetPid: number;
  gracefulTimeoutMs?: number;
  addonPath?: string;
  addon?: RawNativeAddon;
}

export interface TwoStageKillSwitchResult {
  gracefulExited: boolean;
  hardKilled: boolean;
  processAliveAfter: boolean;
  durationMs: number;
}

type ResourceCleanupFn = () => Promise<void> | void;

/**
 * Core process ownership & emergency kill switch (§1.3, §5.5).
 *
 * - Owns a Win32 `JobObject` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) containing
 *   every child process Core starts (`llama-server`, `karta-native-host`, Edge,
 *   sandboxed commands). If Core exits OR is hard-killed by Tauri after 2 s,
 *   Windows closes the Job Object handle and immediately terminates all children
 *   with 0 orphans.
 * - Watches a current-user-SID-protected manual-reset Win32 named stop event
 *   (`Local\karta-stop-<id>`) for graceful shutdown from Tauri tray / hotkey.
 * - Unifies cancellation from voice (`ruko`/`stop`), Telegram `/stop`, IPC
 *   `kill_switch.trigger`, hotkey, and named stop event.
 */
export class CoreKillSwitch extends EventEmitter {
  readonly stopEventName: string;
  private readonly pollIntervalMs: number;
  private readonly gracefulBudgetMs: number;
  private readonly addonPath?: string;
  private readonly addon?: RawNativeAddon;
  private readonly enableJobObject: boolean;
  private readonly onShutdownRequested?: CoreKillSwitchOptions["onShutdownRequested"];

  private jobObject: NativeJobObject | null = null;
  private stopEvent: NativeStopEvent | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  private readonly trackedChildren = new Map<number, TrackedChildProcess>();
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly resourceCleanups = new Map<string, ResourceCleanupFn>();

  private armed = true;
  private disposed = false;
  private inFlightTrigger: Promise<KillSwitchResult> | null = null;
  private lastResult: KillSwitchResult | null = null;

  constructor(options: CoreKillSwitchOptions = {}) {
    super();
    this.stopEventName = (options.stopEventName ?? DEFAULT_STOP_EVENT_NAME).trim();
    this.pollIntervalMs = Math.max(10, Math.min(250, options.pollIntervalMs ?? 25));
    this.gracefulBudgetMs = Math.max(
      100,
      Math.min(KILL_SWITCH_HARD_TIMEOUT_MS - 200, options.gracefulBudgetMs ?? 1_400),
    );
    this.addonPath = options.addonPath;
    this.addon = options.addon;
    this.enableJobObject = options.enableJobObject ?? true;
    this.onShutdownRequested = options.onShutdownRequested;

    const nativeReady =
      Boolean(this.addon) || isNativeAddonAvailable(this.addonPath);

    if (options.jobObject !== undefined) {
      this.jobObject = options.jobObject;
    } else if (this.enableJobObject && nativeReady) {
      this.jobObject = new NativeJobObject({
        addonPath: this.addonPath,
        addon: this.addon,
      });
    }

    const wantStopEvent = options.enableStopEvent ?? nativeReady;
    if (wantStopEvent && nativeReady) {
      this.stopEvent = createStopEvent(this.stopEventName, {
        addonPath: this.addonPath,
        addon: this.addon,
      });
    }
  }

  get isArmed(): boolean {
    return this.armed && !this.disposed;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get hasJobObject(): boolean {
    return this.jobObject !== null && !this.jobObject.isClosed;
  }

  get hasStopEvent(): boolean {
    return this.stopEvent !== null && !this.stopEvent.isClosed;
  }

  getLastResult(): KillSwitchResult | null {
    return this.lastResult;
  }

  /**
   * Starts non-blocking polling of the Win32 named stop event (`Local\karta-stop-...`).
   */
  startWatching(): void {
    if (this.disposed || this.pollTimer || !this.stopEvent) {
      return;
    }
    this.pollTimer = setInterval(() => {
      if (this.disposed || !this.stopEvent || this.stopEvent.isClosed) {
        return;
      }
      try {
        if (this.stopEvent.wait(0)) {
          this.stopWatching();
          void this.trigger({
            source: "stop_event",
            reason: `Named stop event "${this.stopEventName}" signaled`,
            shutdownDaemon: true,
          }).catch(() => {
            // Event errors are emitted via "error" / handled by caller.
          });
        }
      } catch {
        // Ignore transient poll errors during shutdown.
      }
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stopWatching(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Verifies that the named stop event enforces a protected current-user-only SID DACL.
   */
  verifyStopEventDacl(): PipeDaclVerificationResult | null {
    if (!this.stopEvent || this.stopEvent.isClosed) {
      return null;
    }
    return this.stopEvent.verifyDacl();
  }

  /**
   * Assigns a child process PID to Core's owned `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
   * Job Object so closing the Job Object or hard-killing Core leaves 0 orphans.
   */
  assignChildPid(pid: number, label = "child"): boolean {
    if (this.disposed || !Number.isInteger(pid) || pid <= 0) {
      return false;
    }
    this.trackedChildren.set(pid, {
      pid,
      label,
      assignedAt: new Date().toISOString(),
    });
    if (!this.jobObject || this.jobObject.isClosed) {
      return false;
    }
    try {
      this.jobObject.assignPid(pid);
      return true;
    } catch {
      // Child may already be in a nested/non-breakaway job or already exited;
      // keep tracked so explicit termination still covers it during kill switch.
      return false;
    }
  }

  assignChildProcess(
    child: { pid?: number } | null | undefined,
    label = "child",
  ): boolean {
    if (!child?.pid) return false;
    return this.assignChildPid(child.pid, label);
  }

  untrackChildPid(pid: number): void {
    this.trackedChildren.delete(pid);
  }

  getTrackedChildren(): TrackedChildProcess[] {
    return Array.from(this.trackedChildren.values()).map((c) => ({ ...c }));
  }

  getLivingTrackedPids(): number[] {
    const alive: number[] = [];
    for (const pid of this.trackedChildren.keys()) {
      try {
        if (isProcessAlive(pid, this.addonPath, this.addon)) {
          alive.push(pid);
        }
      } catch {
        // Ignore query failures.
      }
    }
    return alive;
  }

  /**
   * Registers a live task's `AbortController` so kill switch immediately cancels it.
   * Returns an unregister callback.
   */
  registerAbortController(
    taskId: string,
    controller: AbortController,
  ): () => void {
    this.activeAbortControllers.set(taskId, controller);
    return () => {
      if (this.activeAbortControllers.get(taskId) === controller) {
        this.activeAbortControllers.delete(taskId);
      }
    };
  }

  /**
   * Registers an async/sync resource cleanup hook (e.g. `llama-server`, `karta-native-host`,
   * Edge browser, Telegram polling) run within the <2s graceful kill-switch budget.
   */
  registerResourceCleanup(
    name: string,
    cleanup: ResourceCleanupFn,
  ): () => void {
    this.resourceCleanups.set(name, cleanup);
    return () => {
      if (this.resourceCleanups.get(name) === cleanup) {
        this.resourceCleanups.delete(name);
      }
    };
  }

  /**
   * Checks a voice transcript for instant kill-switch phrases (`ruko`, `stop`,
   * `band karo`, `रुको`) and triggers the kill switch immediately if matched.
   */
  async triggerFromVoicePhrase(
    transcript: string,
    shutdownDaemon = false,
  ): Promise<KillSwitchResult | null> {
    if (!isKillSwitchPhrase(transcript)) {
      return null;
    }
    return this.trigger({
      source: "voice",
      reason: `Voice kill-switch phrase detected: "${transcript.trim()}"`,
      shutdownDaemon,
    });
  }

  /**
   * Executes the Core kill switch:
   * 1. Aborts all active tasks immediately.
   * 2. Runs registered resource cleanups concurrently within `<2s` graceful budget.
   * 3. Terminates & closes the owned Job Object (plus any tracked straggler PIDs)
   *    guaranteeing **0 orphan child processes**.
   * 4. Re-arms a fresh Job Object unless `shutdownDaemon` is true (in which case
   *    `onShutdownRequested` is invoked to exit Core cleanly).
   */
  async trigger(
    options: TriggerKillSwitchOptions = {},
  ): Promise<KillSwitchResult> {
    if (this.inFlightTrigger) {
      return this.inFlightTrigger;
    }

    const source: KillSwitchSource = options.source ?? "ipc";
    const reason =
      options.reason?.trim() || "Emergency kill switch triggered";
    const shutdownDaemon =
      options.shutdownDaemon ?? source === "stop_event";

    const run = async (): Promise<KillSwitchResult> => {
      const startMs = Date.now();
      this.armed = false;

      let cancelledTasks = 0;
      for (const [taskId, controller] of Array.from(
        this.activeAbortControllers.entries(),
      )) {
        if (!controller.signal.aborted) {
          controller.abort(new Error(`Kill switch triggered (${source}): ${reason}`));
          cancelledTasks += 1;
        }
        this.activeAbortControllers.delete(taskId);
      }

      const cleanups = Array.from(this.resourceCleanups.values());
      if (cleanups.length > 0) {
        let budgetTimer: ReturnType<typeof setTimeout> | undefined;
        const allCleanups = Promise.allSettled(
          cleanups.map((fn) => Promise.resolve().then(() => fn())),
        );
        const budgetTimeout = new Promise<void>((resolve) => {
          budgetTimer = setTimeout(resolve, this.gracefulBudgetMs);
          budgetTimer.unref?.();
        });
        await Promise.race([allCleanups, budgetTimeout]);
        if (budgetTimer) clearTimeout(budgetTimer);
      }

      let terminatedChildren = 0;
      const pidsBeforeClose = Array.from(this.trackedChildren.keys());
      let jobObjectClosed = false;

      if (this.jobObject && !this.jobObject.isClosed) {
        try {
          this.jobObject.terminate(1);
        } catch {
          // Continue to close handle regardless.
        }
        try {
          this.jobObject.close();
          jobObjectClosed = true;
        } catch {
          // Best effort.
        }
        this.jobObject = null;
      }

      // Verify every tracked child PID is gone; hard-kill any straggler that was
      // not inside the Job Object (e.g. fallback environment).
      for (const pid of pidsBeforeClose) {
        try {
          const alive = isProcessAlive(pid, this.addonPath, this.addon);
          if (alive) {
            const killed = terminateProcessByPid(
              pid,
              1,
              this.addonPath,
              this.addon,
            );
            if (killed) terminatedChildren += 1;
          } else {
            terminatedChildren += 1;
          }
        } catch {
          // Process already exited or native helper unavailable.
        }
        this.trackedChildren.delete(pid);
      }

      // Recreate a fresh Job Object if Core is staying alive after killing the active run.
      if (!shutdownDaemon && !this.disposed && this.enableJobObject) {
        const nativeReady =
          Boolean(this.addon) || isNativeAddonAvailable(this.addonPath);
        if (nativeReady) {
          try {
            this.jobObject = new NativeJobObject({
              addonPath: this.addonPath,
              addon: this.addon,
            });
          } catch {
            // Non-fatal if native addon is unavailable.
          }
        }
        this.armed = true;
      }

      const result = KillSwitchResultSchema.parse({
        triggered: true,
        source,
        reason,
        cancelledTasks,
        terminatedChildren,
        jobObjectClosed,
        durationMs: Math.max(0, Date.now() - startMs),
        timestamp: new Date().toISOString(),
      });

      this.lastResult = result;
      this.emit("triggered", result);

      if (shutdownDaemon) {
        this.stopWatching();
        if (this.onShutdownRequested) {
          await Promise.resolve(this.onShutdownRequested(result));
        }
      }

      return result;
    };

    this.inFlightTrigger = run().finally(() => {
      this.inFlightTrigger = null;
    });
    return this.inFlightTrigger;
  }

  /**
   * Releases the stop event watcher, closes the stop event handle, and closes
   * the owned Job Object (killing all remaining assigned child processes).
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.armed = false;
    this.stopWatching();

    for (const controller of this.activeAbortControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort(new Error("CoreKillSwitch disposed"));
      }
    }
    this.activeAbortControllers.clear();

    if (this.stopEvent && !this.stopEvent.isClosed) {
      try {
        this.stopEvent.close();
      } catch {
        // Ignore close errors during teardown.
      }
      this.stopEvent = null;
    }

    if (this.jobObject && !this.jobObject.isClosed) {
      try {
        this.jobObject.terminate(1);
      } catch {
        // Ignore terminate error if empty.
      }
      try {
        this.jobObject.close();
      } catch {
        // Ignore close error.
      }
      this.jobObject = null;
    }

    this.trackedChildren.clear();
  }
}

/**
 * Executes the §1.3 two-stage kill switch against a running Core PID:
 * 1. Signals `Local\karta-stop-<id>` (`OpenEventW` + `SetEvent`) for graceful stop
 *    and waits up to `gracefulTimeoutMs` (default 2000ms).
 * 2. If Core is still alive after 2000ms, calls `TerminateProcess(targetPid)` so
 *    Core's Job Object immediately terminates all children with 0 orphans.
 */
export function executeTwoStageKillSwitch(
  options: TwoStageKillSwitchOptions,
): TwoStageKillSwitchResult {
  const start = Date.now();
  const timeoutMs = Math.max(
    100,
    options.gracefulTimeoutMs ?? KILL_SWITCH_HARD_TIMEOUT_MS,
  );

  try {
    signalStopEvent(options.stopEventName, options.addonPath, options.addon);
  } catch {
    // Even if stop event is absent or Core is wedged, proceed to exit check + hard kill.
  }

  const gracefulExited = waitForProcessExit(
    options.targetPid,
    timeoutMs,
    options.addonPath,
    options.addon,
  );

  let hardKilled = false;
  if (!gracefulExited) {
    hardKilled = terminateProcessByPid(
      options.targetPid,
      1,
      options.addonPath,
      options.addon,
    );
    waitForProcessExit(
      options.targetPid,
      2_000,
      options.addonPath,
      options.addon,
    );
  }

  const processAliveAfter = isProcessAlive(
    options.targetPid,
    options.addonPath,
    options.addon,
  );

  return {
    gracefulExited,
    hardKilled,
    processAliveAfter,
    durationMs: Math.max(0, Date.now() - start),
  };
}
