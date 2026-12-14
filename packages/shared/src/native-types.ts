import { z } from "zod";
import { BoundingBoxSchema } from "./browser-types.js";

// ============================================================================
// Constants & Shared Vault Token Helpers (§1.1, §5.2)
// ============================================================================

export const DESKTOP_LOCKED_MESSAGE_HINGLISH =
  "PC locked hai — desktop actions ke liye unlock karein." as const;

export const DESKTOP_LOCKED_RPC_ERROR_CODE = -32010 as const;

export const DEFAULT_VAULT_NAMESPACE = "karta/vault/" as const;

export const VAULT_TOKEN_PATTERN = /\{\{\s*vault:([a-zA-Z0-9_.-]+)\s*\}\}/g;

/**
 * Extracts unique `{{vault:<key>}}` references from a text string without
 * modifying or evaluating the template.
 */
export function extractVaultTokenKeys(input: string): string[] {
  if (!input) return [];
  const keys: string[] = [];
  const seen = new Set<string>();
  const re = new RegExp(VAULT_TOKEN_PATTERN.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    const key = match[1];
    if (key && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

// ============================================================================
// Vault Schemas & Resolver Interface (§5.2)
// ============================================================================

export const VaultEntryKindSchema = z.enum(["secret", "api_key"]);
export type VaultEntryKind = z.infer<typeof VaultEntryKindSchema>;

export const VaultTargetBindingKindSchema = z.enum(["domain", "origin", "app"]);
export type VaultTargetBindingKind = z.infer<typeof VaultTargetBindingKindSchema>;

export const VaultTargetBindingSchema = z.object({
  kind: VaultTargetBindingKindSchema,
  pattern: z.string().min(1),
  /** Raw binding string persisted in the Rust vault (e.g. "*.irctc.co.in", "127.0.0.1:8080", "app:notepad.exe"). */
  raw: z.string().min(1),
});
export type VaultTargetBinding = z.infer<typeof VaultTargetBindingSchema>;

/**
 * Parses a raw vault allowlist pattern into a typed `VaultTargetBinding`.
 */
export function parseVaultTargetBinding(raw: string): VaultTargetBinding {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Vault target binding pattern must not be empty.");
  }
  if (/^app:/i.test(trimmed)) {
    const appPattern = trimmed.slice(4).trim();
    if (!appPattern) {
      throw new Error(`Invalid app vault target binding "${raw}".`);
    }
    return {
      kind: "app",
      pattern: appPattern,
      raw: `app:${appPattern}`,
    };
  }
  if (/^https?:\/\//i.test(trimmed) || /:\d+$/.test(trimmed)) {
    return {
      kind: "origin",
      pattern: trimmed,
      raw: trimmed,
    };
  }
  return {
    kind: "domain",
    pattern: trimmed,
    raw: trimmed,
  };
}

export function formatVaultTargetBinding(
  binding: VaultTargetBinding | string,
): string {
  if (typeof binding === "string") {
    return binding.trim();
  }
  return binding.raw.trim();
}

export const VaultEntryMetaSchema = z.object({
  key: z.string().min(1),
  kind: VaultEntryKindSchema.default("secret"),
  allowedTargets: z.array(z.string().min(1)).default(() => []),
  bindings: z.array(VaultTargetBindingSchema).optional(),
  createdAt: z.string().min(1).optional(),
  updatedAt: z.string().min(1).optional(),
  namespace: z.string().min(1).optional(),
});
export type VaultEntryMeta = z.infer<typeof VaultEntryMetaSchema>;

export const VaultResolutionFailureReasonSchema = z.enum([
  "not_found",
  "target_not_allowed",
  "invalid_target",
  "invalid_binding",
  "vault_unavailable",
  "decryption_failed",
]);
export type VaultResolutionFailureReason = z.infer<
  typeof VaultResolutionFailureReasonSchema
>;

export const VaultSecretResolutionResultSchema = z.object({
  allowed: z.boolean(),
  key: z.string().min(1),
  target: z.string().min(1),
  /** Resolved secret value (present ONLY when `allowed === true`). Never log or expose to models. */
  value: z.string().optional(),
  matchedBinding: z.string().min(1).optional(),
  reason: VaultResolutionFailureReasonSchema.optional(),
  error: z.string().optional(),
});
export type VaultSecretResolutionResult = z.infer<
  typeof VaultSecretResolutionResultSchema
>;

/**
 * Shared vault resolution contract implemented by `NativeVault` (Rust DPAPI +
 * Windows Credential Manager) and consumed by browser, desktop, and brain layers.
 */
export interface VaultResolver {
  readonly namespace?: string;
  resolveForTarget(
    key: string,
    target: string,
  ): Promise<VaultSecretResolutionResult> | VaultSecretResolutionResult;
  listEntries?(): Promise<VaultEntryMeta[]> | VaultEntryMeta[];
  hasKey?(key: string): Promise<boolean> | boolean;
  getApiKey?(provider: string): Promise<string | null> | string | null;
  setApiKey?(provider: string, apiKey: string): Promise<void> | void;
  deleteApiKey?(provider: string): Promise<boolean> | boolean;
}

// ============================================================================
// Redaction Schemas (§5.2)
// ============================================================================

export const RedactionBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
  padding: z.number().nonnegative().optional(),
  label: z.string().optional(),
});
export type RedactionBox = z.infer<typeof RedactionBoxSchema>;

export const RedactedTextResultSchema = z.object({
  text: z.string(),
  redactedCount: z.number().int().nonnegative(),
  matchedKeys: z.array(z.string()).default(() => []),
});
export type RedactedTextResult = z.infer<typeof RedactedTextResultSchema>;

export const RedactedScreenshotResultSchema = z.object({
  pngBase64: z.string().min(1),
  width: z.number().int().nonnegative().optional(),
  height: z.number().int().nonnegative().optional(),
  redactedBoxCount: z.number().int().nonnegative(),
  redactedBoxes: z.array(RedactionBoxSchema).default(() => []),
  mimeType: z.literal("image/png").default("image/png"),
  timestamp: z.string().min(1).optional(),
});
export type RedactedScreenshotResult = z.infer<
  typeof RedactedScreenshotResultSchema
>;

// ============================================================================
// Sandbox & Named-Pipe Security Schemas (§1.2, §1.3, §3)
// ============================================================================

export const SandboxRunOptionsSchema = z.object({
  cwd: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().max(300_000).default(15_000),
  env: z.record(z.string(), z.string()).optional(),
  inheritEnv: z.boolean().default(false),
  maxMemoryBytes: z.number().int().positive().optional(),
  maxProcesses: z.number().int().positive().max(64).optional(),
  maxOutputBytes: z.number().int().positive().optional(),
});
export type SandboxRunOptions = z.infer<typeof SandboxRunOptionsSchema>;

export const SandboxRunResultSchema = z.object({
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  timedOut: z.boolean(),
  restrictedTokenUsed: z.boolean(),
  jobObjectUsed: z.boolean(),
  durationMs: z.number().nonnegative(),
  pid: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
});
export type SandboxRunResult = z.infer<typeof SandboxRunResultSchema>;

export const PipeDaclVerificationResultSchema = z.object({
  pipePath: z.string().min(1),
  currentUserSid: z.string().min(1),
  allowedSids: z.array(z.string()).default(() => []),
  currentUserOnly: z.boolean(),
  daclProtected: z.boolean().optional(),
  sddl: z.string().optional(),
  error: z.string().optional(),
});
export type PipeDaclVerificationResult = z.infer<
  typeof PipeDaclVerificationResultSchema
>;

// ============================================================================
// Desktop / UIA Schemas (§1.1, §1.2, §3, §5.2)
// ============================================================================

export const DesktopRefSchema = z
  .string()
  .regex(/^@u[1-9]\d*$/, "Desktop element ref must match '@u1'..'@uN'");
export type DesktopRef = z.infer<typeof DesktopRefSchema>;

export const DesktopSessionStateSchema = z.object({
  unlocked: z.boolean(),
  sessionId: z.number().int().nonnegative(),
  isInteractive: z.boolean().default(true),
  reason: z.string().optional(),
  messageHinglish: z.string().optional(),
});
export type DesktopSessionState = z.infer<typeof DesktopSessionStateSchema>;

export const DesktopWindowInfoSchema = z.object({
  hwnd: z.number().int(),
  pid: z.number().int().nonnegative(),
  processName: z.string(),
  title: z.string(),
  bounds: BoundingBoxSchema.optional(),
  focused: z.boolean().default(false),
  elevated: z.boolean().default(false),
});
export type DesktopWindowInfo = z.infer<typeof DesktopWindowInfoSchema>;

export const DesktopElementSchema = z.object({
  ref: DesktopRefSchema,
  controlType: z.string().min(1),
  name: z.string().default(""),
  automationId: z.string().optional(),
  value: z.string().optional(),
  isPassword: z.boolean().default(false),
  isEnabled: z.boolean().default(true),
  bounds: BoundingBoxSchema.optional(),
  isSelected: z.boolean().optional(),
  isChecked: z.boolean().optional(),
  hasKeyboardFocus: z.boolean().optional(),
  className: z.string().optional(),
});
export type DesktopElement = z.infer<typeof DesktopElementSchema>;

export const DesktopObservationSchema = z.object({
  window: DesktopWindowInfoSchema,
  elements: z.array(DesktopElementSchema).default(() => []),
  focusedRef: DesktopRefSchema.optional(),
  truncated: z.boolean().default(false),
  elevated: z.boolean().default(false),
  untrusted: z.literal(true).default(true),
  redactedCount: z.number().int().nonnegative().default(0),
  screenshotBase64: z.string().optional(),
  timestamp: z.string().min(1),
});
export type DesktopObservation = z.infer<typeof DesktopObservationSchema>;

export const DesktopTargetSelectorSchema = z
  .object({
    ref: DesktopRefSchema.optional(),
    automationId: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    controlType: z.string().min(1).optional(),
    hwnd: z.number().int().optional(),
  })
  .refine(
    (s) => Boolean(s.ref || s.automationId || s.name || s.controlType),
    {
      message:
        "DesktopTargetSelector must specify at least one of ref, automationId, name, or controlType.",
    },
  );
export type DesktopTargetSelector = z.infer<typeof DesktopTargetSelectorSchema>;

export const DesktopActionResultSchema = z.object({
  ok: z.boolean(),
  action: z.string().min(1),
  window: DesktopWindowInfoSchema.optional(),
  targetRef: DesktopRefSchema.optional(),
  methodUsed: z.string().optional(),
  text: z.string().optional(),
  value: z.string().optional(),
  redactedCount: z.number().int().nonnegative().optional(),
  locked: z.boolean().optional(),
  elevated: z.boolean().optional(),
  error: z.string().optional(),
  errorCode: z.number().int().optional(),
  durationMs: z.number().nonnegative().optional(),
  observation: DesktopObservationSchema.optional(),
});
export type DesktopActionResult = z.infer<typeof DesktopActionResultSchema>;

// ============================================================================
// Native Host Health & Watchdog Restart Schemas (§1.2)
// ============================================================================

export const NativeHostStatusSchema = z.enum([
  "stopped",
  "starting",
  "ready",
  "restarting",
  "crashed",
  "failed",
]);
export type NativeHostStatus = z.infer<typeof NativeHostStatusSchema>;

export const NativeHostHealthSchema = z.object({
  status: NativeHostStatusSchema,
  connected: z.boolean(),
  pid: z.number().int().nonnegative().nullable(),
  pipeName: z.string().nullable(),
  uiaThreadMta: z.boolean(),
  restartCount: z.number().int().nonnegative(),
  consecutiveCrashCount: z.number().int().nonnegative().default(0),
  startedAt: z.string().nullable(),
  lastPingAt: z.string().nullable(),
  lastError: z.string().nullable().optional(),
  version: z.string().optional(),
});
export type NativeHostHealth = z.infer<typeof NativeHostHealthSchema>;

export const NativeHostRestartEventSchema = z.object({
  previousPipe: z.string().nullable(),
  newPipe: z.string().min(1),
  previousPid: z.number().int().nonnegative().nullable(),
  newPid: z.number().int().nonnegative(),
  restartCount: z.number().int().positive(),
  reason: z.string().min(1),
  exitCode: z.number().int().nullable().optional(),
  stderrTail: z.string().optional(),
  timestamp: z.string().min(1),
});
export type NativeHostRestartEvent = z.infer<
  typeof NativeHostRestartEventSchema
>;

// ============================================================================
// Gateway Session & Message Schemas (§1.2, §5.5)
// ============================================================================

export const GatewayChannelSchema = z.enum(["tauri-pipe", "telegram"]);
export type GatewayChannel = z.infer<typeof GatewayChannelSchema>;

export const GatewayMessageDirectionSchema = z.enum([
  "inbound",
  "outbound",
  "system",
]);
export type GatewayMessageDirection = z.infer<
  typeof GatewayMessageDirectionSchema
>;

export const GatewayMessageSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  channel: GatewayChannelSchema,
  direction: GatewayMessageDirectionSchema,
  text: z.string(),
  timestamp: z.string().min(1),
  redacted: z.boolean().default(true),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type GatewayMessage = z.infer<typeof GatewayMessageSchema>;

export const GatewaySessionSnapshotSchema = z.object({
  sessionId: z.string().min(1),
  userId: z.string().min(1),
  channel: GatewayChannelSchema,
  paired: z.boolean(),
  connected: z.boolean(),
  pairedAt: z.string().min(1),
  lastActivityAt: z.string().min(1),
  inboundCount: z.number().int().nonnegative(),
  outboundCount: z.number().int().nonnegative(),
  systemNoticeCount: z.number().int().nonnegative(),
  droppedMessageCount: z.number().int().nonnegative(),
  screenshotRepliesEnabled: z.boolean().default(true),
  privacyNotice: z.string().min(1),
  recentMessages: z.array(GatewayMessageSchema).default(() => []),
});
export type GatewaySessionSnapshot = z.infer<
  typeof GatewaySessionSnapshotSchema
>;
