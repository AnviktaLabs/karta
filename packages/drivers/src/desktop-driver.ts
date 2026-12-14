import {
  DEFAULT_VAULT_NAMESPACE,
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  DESKTOP_LOCKED_RPC_ERROR_CODE,
  DesktopActionResultSchema,
  DesktopObservationSchema,
  DesktopRefSchema,
  DesktopSessionStateSchema,
  DesktopWindowInfoSchema,
  RedactedScreenshotResultSchema,
  extractVaultTokenKeys,
  type DesktopActionResult,
  type DesktopObservation,
  type DesktopSessionState,
  type DesktopTargetSelector,
  type DesktopWindowInfo,
  type NativeHostHealth,
  type RedactedScreenshotResult,
  type RedactionBox,
  type SandboxRunOptions,
  type SandboxRunResult,
} from "@anvikta-labs/karta-shared";
import { NativeSandbox, NativeVault } from "./native-addon.js";
import {
  NativeHostClient,
  NativeHostRpcError,
  type NativeHostClientOptions,
} from "./native-host-client.js";

export class DesktopLockedError extends Error {
  readonly code = DESKTOP_LOCKED_RPC_ERROR_CODE;
  readonly locked = true as const;

  constructor(message: string = DESKTOP_LOCKED_MESSAGE_HINGLISH) {
    super(message);
    this.name = "DesktopLockedError";
  }
}

export interface DesktopDriverOptions extends NativeHostClientOptions {
  /** Pre-configured `NativeHostClient` instance (optional; created automatically if omitted). */
  hostClient?: NativeHostClient;
  /** Pre-configured `NativeVault` instance (optional; created lazily with `vaultNamespace` if omitted). */
  vault?: NativeVault;
  /** Pre-configured `NativeSandbox` instance (optional; created lazily if omitted). */
  sandbox?: NativeSandbox;
  /** Optional hook overriding `desktop.session_state` (useful for locked-PC unit tests). */
  sessionStateProvider?: () =>
    | Promise<DesktopSessionState>
    | DesktopSessionState;
}

export interface DesktopFocusWindowTarget {
  hwnd?: number;
  pid?: number;
  processName?: string;
  titleContains?: string;
  app?: string;
}

export interface DesktopObserveOptions {
  hwnd?: number;
  pid?: number;
  processName?: string;
  titleContains?: string;
  app?: string;
  maxElements?: number;
  maxDepth?: number;
  includeScreenshot?: boolean;
}

export interface DesktopTypeOptions {
  hwnd?: number;
  allowVisibleField?: boolean;
  clearFirst?: boolean;
  vaultNamespace?: string;
}

export interface DesktopCaptureOptions {
  hwnd?: number;
  pid?: number;
  processName?: string;
  titleContains?: string;
  app?: string;
  desktop?: boolean;
  redactBboxes?: readonly RedactionBox[];
  coordinateSpace?: "window" | "screen";
  outputPath?: string;
}

function normalizeDesktopTarget(
  target: DesktopTargetSelector | string,
  extraHwnd?: number,
): Record<string, unknown> {
  if (typeof target === "string") {
    const trimmed = target.trim();
    const isRef = DesktopRefSchema.safeParse(trimmed).success;
    return {
      ...(isRef ? { ref: trimmed } : { name: trimmed }),
      ...(extraHwnd !== undefined ? { hwnd: extraHwnd } : {}),
    };
  }
  return {
    ...(target.ref ? { ref: target.ref } : {}),
    ...(target.automationId ? { automationId: target.automationId } : {}),
    ...(target.name ? { name: target.name } : {}),
    ...(target.controlType ? { controlType: target.controlType } : {}),
    ...((target.hwnd ?? extraHwnd) !== undefined
      ? { hwnd: target.hwnd ?? extraHwnd }
      : {}),
  };
}

function normalizeFocusTarget(
  target: DesktopFocusWindowTarget | string,
): Record<string, unknown> {
  if (typeof target === "string") {
    const trimmed = target.trim();
    if (/\.exe$/i.test(trimmed)) {
      return { processName: trimmed };
    }
    return { titleContains: trimmed };
  }
  return {
    ...(target.hwnd !== undefined ? { hwnd: target.hwnd } : {}),
    ...(target.pid !== undefined ? { pid: target.pid } : {}),
    ...(target.processName ? { processName: target.processName } : {}),
    ...(target.titleContains ? { titleContains: target.titleContains } : {}),
    ...(target.app ? { app: target.app } : {}),
  };
}

function parseActionResult(
  action: string,
  raw: Record<string, unknown> | null | undefined,
  durationMs: number,
): DesktopActionResult {
  const payload = raw ?? {};
  const ok = typeof payload["ok"] === "boolean" ? payload["ok"] : true;
  return DesktopActionResultSchema.parse({
    ok,
    action,
    window: payload["window"],
    targetRef: payload["targetRef"] ?? payload["ref"],
    methodUsed:
      typeof payload["methodUsed"] === "string"
        ? payload["methodUsed"]
        : typeof payload["method"] === "string"
          ? payload["method"]
          : undefined,
    text: typeof payload["text"] === "string" ? payload["text"] : undefined,
    value: typeof payload["value"] === "string" ? payload["value"] : undefined,
    redactedCount:
      typeof payload["redactedCount"] === "number"
        ? payload["redactedCount"]
        : undefined,
    locked:
      typeof payload["locked"] === "boolean" ? payload["locked"] : undefined,
    elevated:
      typeof payload["elevated"] === "boolean" ? payload["elevated"] : undefined,
    error: typeof payload["error"] === "string" ? payload["error"] : undefined,
    errorCode:
      typeof payload["errorCode"] === "number"
        ? payload["errorCode"]
        : undefined,
    durationMs,
    observation: payload["observation"],
  });
}

/**
 * High-level Windows desktop automation driver wrapping:
 * - `NativeHostClient` (`karta-native-host.exe` over per-launch named pipe + watchdog)
 * - `NativeVault` (Windows Credential Manager + DPAPI + domain/app binding)
 * - `NativeSandbox` (Win32 Restricted Token + Job Object command execution)
 *
 * Enforces §1.1 locked-PC checks before every desktop UIA/input/capture call
 * (while allowing sandboxed shell execution per §1.1).
 */
export class DesktopDriver {
  private readonly hostClient: NativeHostClient;
  private readonly ownsHostClient: boolean;
  private readonly vaultNamespace: string;
  private readonly addonPath?: string;
  private readonly sessionStateProvider?: () =>
    | Promise<DesktopSessionState>
    | DesktopSessionState;
  private vaultInstance?: NativeVault;
  private sandboxInstance?: NativeSandbox;

  constructor(options: DesktopDriverOptions = {}) {
    this.vaultNamespace = options.vaultNamespace ?? DEFAULT_VAULT_NAMESPACE;
    this.addonPath = options.addonPath;
    this.sessionStateProvider = options.sessionStateProvider;
    this.vaultInstance = options.vault;
    this.sandboxInstance = options.sandbox;

    if (options.hostClient) {
      this.hostClient = options.hostClient;
      this.ownsHostClient = false;
    } else {
      this.hostClient = new NativeHostClient({
        ...options,
        vaultNamespace: this.vaultNamespace,
      });
      this.ownsHostClient = true;
    }
  }

  async start(): Promise<void> {
    await this.hostClient.start();
  }

  async stop(): Promise<void> {
    if (this.ownsHostClient) {
      await this.hostClient.stop();
    }
  }

  getHostClient(): NativeHostClient {
    return this.hostClient;
  }

  getVault(): NativeVault {
    if (!this.vaultInstance) {
      this.vaultInstance = new NativeVault({
        namespace: this.vaultNamespace,
        addonPath: this.addonPath,
      });
    }
    return this.vaultInstance;
  }

  getSandbox(): NativeSandbox {
    if (!this.sandboxInstance) {
      this.sandboxInstance = new NativeSandbox({
        addonPath: this.addonPath,
      });
    }
    return this.sandboxInstance;
  }

  getHostHealth(): NativeHostHealth {
    return this.hostClient.getHealth();
  }

  async registerRedactionKey(key: string): Promise<void> {
    await this.hostClient.registerRedactionKey(key);
  }

  /**
   * Queries Win32 `OpenInputDesktop` + WTS session state on `karta-native-host.exe`.
   */
  async getSessionState(): Promise<DesktopSessionState> {
    if (this.sessionStateProvider) {
      const raw = await this.sessionStateProvider();
      return DesktopSessionStateSchema.parse(raw);
    }
    const raw = await this.hostClient.call<Record<string, unknown>>(
      "desktop.session_state",
    );
    return DesktopSessionStateSchema.parse({
      unlocked: Boolean(raw?.["unlocked"]),
      sessionId: Number(raw?.["sessionId"] ?? 0),
      isInteractive:
        typeof raw?.["isInteractive"] === "boolean"
          ? raw["isInteractive"]
          : Boolean(raw?.["unlocked"]),
      reason:
        typeof raw?.["reason"] === "string" ? raw["reason"] : undefined,
      messageHinglish:
        typeof raw?.["messageHinglish"] === "string"
          ? raw["messageHinglish"]
          : raw?.["unlocked"] === false
            ? DESKTOP_LOCKED_MESSAGE_HINGLISH
            : undefined,
    });
  }

  private async assertDesktopUnlocked(): Promise<void> {
    const state = await this.getSessionState();
    if (!state.unlocked) {
      throw new DesktopLockedError(
        state.messageHinglish || DESKTOP_LOCKED_MESSAGE_HINGLISH,
      );
    }
  }

  private async checkLockedForAction(
    action: string,
  ): Promise<DesktopActionResult | null> {
    const state = await this.getSessionState();
    if (!state.unlocked) {
      return DesktopActionResultSchema.parse({
        ok: false,
        action,
        locked: true,
        error: state.messageHinglish || DESKTOP_LOCKED_MESSAGE_HINGLISH,
        errorCode: DESKTOP_LOCKED_RPC_ERROR_CODE,
      });
    }
    return null;
  }

  private mapRpcErrorToActionResult(
    action: string,
    error: unknown,
    durationMs: number,
  ): DesktopActionResult {
    if (error instanceof DesktopLockedError) {
      return DesktopActionResultSchema.parse({
        ok: false,
        action,
        locked: true,
        error: error.message,
        errorCode: DESKTOP_LOCKED_RPC_ERROR_CODE,
        durationMs,
      });
    }
    if (error instanceof NativeHostRpcError) {
      const isLocked = error.isDesktopLocked;
      return DesktopActionResultSchema.parse({
        ok: false,
        action,
        locked: isLocked || undefined,
        error: isLocked ? DESKTOP_LOCKED_MESSAGE_HINGLISH : error.message,
        errorCode: error.code,
        durationMs,
      });
    }
    throw error;
  }

  async listWindows(opts?: {
    includeUntitled?: boolean;
  }): Promise<DesktopWindowInfo[]> {
    await this.assertDesktopUnlocked();
    try {
      const raw = await this.hostClient.call<
        DesktopWindowInfo[] | { windows?: DesktopWindowInfo[] }
      >("uia.list_windows", opts ? { ...opts } : undefined);
      const list = Array.isArray(raw) ? raw : (raw?.windows ?? []);
      return list.map((win) => DesktopWindowInfoSchema.parse(win));
    } catch (error) {
      if (error instanceof NativeHostRpcError && error.isDesktopLocked) {
        throw new DesktopLockedError(DESKTOP_LOCKED_MESSAGE_HINGLISH);
      }
      throw error;
    }
  }

  async focusWindow(
    target: DesktopFocusWindowTarget | string,
  ): Promise<DesktopActionResult> {
    const locked = await this.checkLockedForAction("focus_window");
    if (locked) return locked;

    const started = Date.now();
    try {
      const raw = await this.hostClient.call<Record<string, unknown>>(
        "uia.focus_window",
        normalizeFocusTarget(target),
      );
      return parseActionResult("focus_window", raw, Date.now() - started);
    } catch (error) {
      return this.mapRpcErrorToActionResult(
        "focus_window",
        error,
        Date.now() - started,
      );
    }
  }

  async observe(opts: DesktopObserveOptions = {}): Promise<DesktopObservation> {
    await this.assertDesktopUnlocked();
    try {
      const raw = await this.hostClient.call<Record<string, unknown>>(
        "uia.observe",
        {
          ...(opts.hwnd !== undefined ? { hwnd: opts.hwnd } : {}),
          ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
          ...(opts.processName ? { processName: opts.processName } : {}),
          ...(opts.titleContains ? { titleContains: opts.titleContains } : {}),
          ...(opts.app ? { app: opts.app } : {}),
          ...(opts.maxElements !== undefined
            ? { maxElements: opts.maxElements }
            : {}),
          ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
          ...(opts.includeScreenshot !== undefined
            ? { includeScreenshot: opts.includeScreenshot }
            : {}),
        },
      );

      return DesktopObservationSchema.parse({
        ...raw,
        untrusted: true,
        redactedCount:
          typeof raw?.["redactedCount"] === "number" ? raw["redactedCount"] : 0,
        timestamp:
          typeof raw?.["timestamp"] === "string"
            ? raw["timestamp"]
            : new Date().toISOString(),
      });
    } catch (error) {
      if (error instanceof NativeHostRpcError && error.isDesktopLocked) {
        throw new DesktopLockedError(DESKTOP_LOCKED_MESSAGE_HINGLISH);
      }
      throw error;
    }
  }

  async click(
    target: DesktopTargetSelector | string,
    opts?: { hwnd?: number },
  ): Promise<DesktopActionResult> {
    const locked = await this.checkLockedForAction("click");
    if (locked) return locked;

    const started = Date.now();
    try {
      const raw = await this.hostClient.call<Record<string, unknown>>(
        "uia.click",
        normalizeDesktopTarget(target, opts?.hwnd),
      );
      return parseActionResult("click", raw, Date.now() - started);
    } catch (error) {
      return this.mapRpcErrorToActionResult(
        "click",
        error,
        Date.now() - started,
      );
    }
  }

  /**
   * Types text or `{{vault:<key>}}` into a desktop UIA control.
   * Vault templates are NEVER resolved in TypeScript — they are passed
   * verbatim to `karta-native-host.exe`, which resolves and enforces
   * `app:<processName>` binding + `isPassword` checks 100% inside Rust.
   */
  async type(
    target: DesktopTargetSelector | string,
    text: string,
    opts: DesktopTypeOptions = {},
  ): Promise<DesktopActionResult> {
    const locked = await this.checkLockedForAction("type");
    if (locked) return locked;

    const vaultKeys = extractVaultTokenKeys(text);
    const started = Date.now();
    try {
      const raw = await this.hostClient.call<Record<string, unknown>>(
        "uia.type",
        {
          ...normalizeDesktopTarget(target, opts.hwnd),
          text,
          ...(opts.allowVisibleField !== undefined
            ? { allowVisibleField: opts.allowVisibleField }
            : {}),
          ...(opts.clearFirst !== undefined
            ? { clearFirst: opts.clearFirst }
            : {}),
          ...(opts.vaultNamespace
            ? { vaultNamespace: opts.vaultNamespace }
            : {}),
        },
      );
      const parsed = parseActionResult("type", raw, Date.now() - started);
      if (parsed.ok) {
        for (const key of vaultKeys) {
          this.hostClient.trackRedactionKey(key);
        }
      }
      return parsed;
    } catch (error) {
      return this.mapRpcErrorToActionResult("type", error, Date.now() - started);
    }
  }

  async select(
    target: DesktopTargetSelector | string,
    value: string,
    opts?: { hwnd?: number },
  ): Promise<DesktopActionResult> {
    const locked = await this.checkLockedForAction("select");
    if (locked) return locked;

    const started = Date.now();
    try {
      const raw = await this.hostClient.call<Record<string, unknown>>(
        "uia.select",
        {
          ...normalizeDesktopTarget(target, opts?.hwnd),
          value,
        },
      );
      return parseActionResult("select", raw, Date.now() - started);
    } catch (error) {
      return this.mapRpcErrorToActionResult(
        "select",
        error,
        Date.now() - started,
      );
    }
  }

  async key(
    combo: string,
    opts?: { hwnd?: number },
  ): Promise<DesktopActionResult> {
    const locked = await this.checkLockedForAction("key");
    if (locked) return locked;

    const started = Date.now();
    try {
      const raw = await this.hostClient.call<Record<string, unknown>>(
        "uia.key",
        {
          combo,
          ...(opts?.hwnd !== undefined ? { hwnd: opts.hwnd } : {}),
        },
      );
      return parseActionResult("key", raw, Date.now() - started);
    } catch (error) {
      return this.mapRpcErrorToActionResult("key", error, Date.now() - started);
    }
  }

  async readText(
    target?: DesktopTargetSelector | string,
    opts?: { hwnd?: number },
  ): Promise<DesktopActionResult> {
    const locked = await this.checkLockedForAction("read_text");
    if (locked) return locked;

    const started = Date.now();
    try {
      const params: Record<string, unknown> = target
        ? normalizeDesktopTarget(target, opts?.hwnd)
        : opts?.hwnd !== undefined
          ? { hwnd: opts.hwnd }
          : {};
      const raw = await this.hostClient.call<Record<string, unknown>>(
        "uia.read_text",
        params,
      );
      return parseActionResult("read_text", raw, Date.now() - started);
    } catch (error) {
      return this.mapRpcErrorToActionResult(
        "read_text",
        error,
        Date.now() - started,
      );
    }
  }

  async captureScreenshot(
    opts: DesktopCaptureOptions = {},
  ): Promise<RedactedScreenshotResult> {
    await this.assertDesktopUnlocked();
    try {
      const raw = await this.hostClient.call<Record<string, unknown>>(
        "capture.screenshot",
        {
          ...(opts.hwnd !== undefined ? { hwnd: opts.hwnd } : {}),
          ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
          ...(opts.processName ? { processName: opts.processName } : {}),
          ...(opts.titleContains ? { titleContains: opts.titleContains } : {}),
          ...(opts.app ? { app: opts.app } : {}),
          ...(opts.desktop !== undefined ? { desktop: opts.desktop } : {}),
          ...(opts.coordinateSpace
            ? { coordinateSpace: opts.coordinateSpace }
            : {}),
          ...(opts.outputPath ? { outputPath: opts.outputPath } : {}),
          ...(opts.redactBboxes?.length
            ? {
                redactBboxes: opts.redactBboxes.map((b) => ({
                  x: Math.round(b.x),
                  y: Math.round(b.y),
                  width: Math.round(b.width),
                  height: Math.round(b.height),
                  ...(b.padding !== undefined
                    ? { padding: Math.round(b.padding) }
                    : {}),
                })),
              }
            : {}),
        },
      );

      const pngBase64 =
        typeof raw?.["pngBase64"] === "string"
          ? raw["pngBase64"]
          : typeof raw?.["screenshotBase64"] === "string"
            ? raw["screenshotBase64"]
            : "";

      return RedactedScreenshotResultSchema.parse({
        pngBase64,
        width: typeof raw?.["width"] === "number" ? raw["width"] : undefined,
        height: typeof raw?.["height"] === "number" ? raw["height"] : undefined,
        redactedBoxCount:
          typeof raw?.["redactedBoxCount"] === "number"
            ? raw["redactedBoxCount"]
            : Array.isArray(raw?.["redactedBoxes"])
              ? raw["redactedBoxes"].length
              : 0,
        redactedBoxes: Array.isArray(raw?.["redactedBoxes"])
          ? raw["redactedBoxes"]
          : [],
        mimeType: "image/png",
        timestamp:
          typeof raw?.["timestamp"] === "string"
            ? raw["timestamp"]
            : new Date().toISOString(),
      });
    } catch (error) {
      if (error instanceof NativeHostRpcError && error.isDesktopLocked) {
        throw new DesktopLockedError(DESKTOP_LOCKED_MESSAGE_HINGLISH);
      }
      throw error;
    }
  }

  /**
   * Executes a command via the Rust Restricted Token + Job Object sandbox.
   * Allowed even when the PC is locked (§1.1).
   */
  runSandboxed(
    cmd: string,
    args: readonly string[] = [],
    opts: Partial<SandboxRunOptions> = {},
  ): SandboxRunResult {
    return this.getSandbox().run(cmd, args, opts);
  }
}
