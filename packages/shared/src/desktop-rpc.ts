import { z } from "zod";
import {
  ActionSchema,
  HandoverReasonSchema,
  SafetyTierSchema,
} from "./actions.js";
import {
  AgentRunModeSchema,
  AgentUsageSummarySchema,
  AuditEntrySchema,
  BoundingBoxSchema,
  TaskEnvelopeSchema,
} from "./browser-types.js";
import {
  BrainConfigSchema,
  BrainRoleSchema,
  CostGuardConfigSchema,
  CustomProviderConfigSchema,
  HardwareTierSchema,
  LocalConfigSchema,
  ModelSpecSchema,
  ProviderIdSchema,
} from "./config.js";
import {
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  DESKTOP_LOCKED_RPC_ERROR_CODE,
  NativeHostHealthSchema,
  RedactionBoxSchema,
} from "./native-types.js";

// ============================================================================
// IPC Naming, Constants & Exact Architecture Copy (§1.1–1.3, §2.3, §5.1, §5.5)
// ============================================================================

export const CORE_PIPE_PREFIX = "\\\\.\\pipe\\karta-core-" as const;
export const DEFAULT_CORE_PIPE_ID = "default" as const;
export const DEFAULT_CORE_PIPE_NAME = `${CORE_PIPE_PREFIX}${DEFAULT_CORE_PIPE_ID}` as const;

export const STOP_EVENT_PREFIX = "Local\\karta-stop-" as const;
export const DEFAULT_STOP_EVENT_ID = "default" as const;
export const DEFAULT_STOP_EVENT_NAME = `${STOP_EVENT_PREFIX}${DEFAULT_STOP_EVENT_ID}` as const;

export const KILL_SWITCH_HARD_TIMEOUT_MS = 2_000 as const;

/** Exact one-time non-blocking upgrade tip copy from architecture-v6.1.md §2.3. */
export const UPGRADE_TIP_COPY =
  "Task complete ✅ using your local model. Adding a frontier model (Gemini, DeepSeek, OpenAI…) gives better results on complex tasks. `karta keys set <provider>`" as const;

/** Exact CAPTCHA handover reply from architecture-v6.1.md §5.1. */
export const CAPTCHA_HANDOVER_MESSAGE_HINGLISH =
  "Is page par CAPTCHA hai — PC par aap khud bharein, phir 'continue' bhejein." as const;

/** Exact Telegram privacy notice from architecture-v6.1.md §5.5. */
export const TELEGRAM_PRIVACY_NOTICE_TEXT =
  "Telegram is not local: voice notes, screenshots, and replies pass through Telegram's servers. Vault values are redacted before sending and screenshot replies can be disabled." as const;

export const T3_VOICE_REFUSAL_MESSAGE_HINGLISH =
  "T3 approval ke liye sirf voice kaafi nahi hai — kripya Karta UI ya Telegram button se confirm karein." as const;

export const DESKTOP_RPC_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  DESKTOP_LOCKED: DESKTOP_LOCKED_RPC_ERROR_CODE,
  T3_VOICE_FORBIDDEN: -32020,
  LICENSE_NOT_ACCEPTED: -32021,
  NOT_FOUND: -32022,
  UNAUTHORIZED: -32023,
  CONFLICT: -32024,
  KILL_SWITCH_ACTIVE: -32025,
} as const);

const SAFE_IPC_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function validateIpcInstanceId(id: string): string {
  const trimmed = id.trim();
  if (!SAFE_IPC_ID_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid IPC instance id "${id}". Must match ${SAFE_IPC_ID_PATTERN.source}.`,
    );
  }
  return trimmed;
}

/**
 * Builds the current-user-SID-locked named pipe path (`\\.\pipe\karta-core-<id>`).
 */
export function buildCorePipeName(id: string = DEFAULT_CORE_PIPE_ID): string {
  return `${CORE_PIPE_PREFIX}${validateIpcInstanceId(id)}`;
}

/**
 * Builds the current-user-SID-locked Win32 named stop event (`Local\karta-stop-<id>`).
 */
export function buildStopEventName(id: string = DEFAULT_STOP_EVENT_ID): string {
  return `${STOP_EVENT_PREFIX}${validateIpcInstanceId(id)}`;
}

// ============================================================================
// Hardware Tier Detection & Task Scheduler Schemas (§1.1, §2.5, §10)
// ============================================================================

export const ResolvedHardwareTierSchema = z.enum(["lite", "standard", "gpu"]);

export const GpuCapabilitySchema = z.object({
  detected: z.boolean(),
  name: z.string().optional(),
  vendor: z.string().optional(),
  vramBytes: z.number().nonnegative().optional(),
  vramGb: z.number().nonnegative().optional(),
  backend: z.enum(["vulkan", "cuda", "directml", "none"]).default("none"),
});
export type GpuCapability = z.infer<typeof GpuCapabilitySchema>;

export const LiteRamBudgetSchema = z.object({
  osIdleGb: z.string(),
  edgeGb: z.string(),
  nodeCoreGb: z.string(),
  modelsPeakGb: z.string(),
  unloadIdleSeconds: z.number().int().positive(),
  closeWebViewOnTrayMinimize: z.boolean(),
});
export type LiteRamBudget = z.infer<typeof LiteRamBudgetSchema>;

export const HardwareTierReportSchema = z.object({
  detectedTier: ResolvedHardwareTierSchema,
  effectiveTier: ResolvedHardwareTierSchema,
  overridden: z.boolean().default(false),
  totalRamBytes: z.number().nonnegative(),
  freeRamBytes: z.number().nonnegative(),
  totalRamGb: z.number().nonnegative(),
  freeRamGb: z.number().nonnegative(),
  cpuCores: z.number().int().positive(),
  gpu: GpuCapabilitySchema,
  recommendedCtxSize: z.number().int().positive(),
  recommendedBrain: z.object({
    fast: z.string().min(1),
    planner: z.string().min(1),
    vision: z.string().min(1),
  }),
  ramBudget: LiteRamBudgetSchema,
  notes: z.array(z.string()).default(() => []),
  detectedAt: z.string().min(1),
});
export type HardwareTierReport = z.infer<typeof HardwareTierReportSchema>;

export const TaskSchedulerStateSchema = z.enum([
  "Ready",
  "Running",
  "Disabled",
  "Queued",
  "Unknown",
  "NotRegistered",
]);
export type TaskSchedulerState = z.infer<typeof TaskSchedulerStateSchema>;

export const TaskSchedulerStatusSchema = z.object({
  taskName: z.string().min(1).default("KartaCore"),
  registered: z.boolean(),
  state: TaskSchedulerStateSchema,
  logonTrigger: z.boolean(),
  interactiveTokenOnly: z.boolean(),
  session0Safe: z.boolean(),
  nextRunTime: z.string().nullable().optional(),
  lastRunTime: z.string().nullable().optional(),
  lastTaskResult: z.number().int().nullable().optional(),
  command: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});
export type TaskSchedulerStatus = z.infer<typeof TaskSchedulerStatusSchema>;

// ============================================================================
// Telegram Pairing & Numbered-Mark Schemas (§2.3, §5.2, §5.5)
// ============================================================================

export const TelegramPairingTokenPayloadSchema = z.object({
  token: z.string().min(16),
  botUsername: z.string().min(1),
  deepLink: z.string().url(),
  startCommand: z.string().min(1),
  qrSvg: z.string().min(1),
  qrAscii: z.string().min(1),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1),
  ttlSeconds: z.number().int().positive(),
  privacyNotice: z.string().min(1).default(TELEGRAM_PRIVACY_NOTICE_TEXT),
});
export type TelegramPairingTokenPayload = z.infer<
  typeof TelegramPairingTokenPayloadSchema
>;

export const TelegramPairedDeviceSchema = z.object({
  telegramUserId: z.string().min(1),
  chatId: z.string().min(1),
  pairedAt: z.string().min(1),
  screenshotRepliesEnabled: z.boolean().default(true),
  label: z.string().optional(),
  username: z.string().optional(),
});
export type TelegramPairedDevice = z.infer<typeof TelegramPairedDeviceSchema>;

export const TelegramStatusSchema = z.object({
  configured: z.boolean(),
  running: z.boolean(),
  botUsername: z.string().nullable(),
  pairedDevices: z.array(TelegramPairedDeviceSchema).default(() => []),
  screenshotRepliesEnabled: z.boolean().default(true),
  privacyNotice: z.string().min(1).default(TELEGRAM_PRIVACY_NOTICE_TEXT),
  activePairing: TelegramPairingTokenPayloadSchema.nullable().optional(),
});
export type TelegramStatus = z.infer<typeof TelegramStatusSchema>;

export const NumberedMarkCandidateSchema = z.object({
  index: z.number().int().positive(),
  label: z.string().min(1),
  box: BoundingBoxSchema,
  ref: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
});
export type NumberedMarkCandidate = z.infer<typeof NumberedMarkCandidateSchema>;

export const NumberedMarkScreenshotPayloadSchema = z.object({
  /** Omitted when `screenshotRepliesEnabled === false`. */
  pngBase64: z.string().min(1).optional(),
  mimeType: z.literal("image/png").default("image/png"),
  width: z.number().int().nonnegative().optional(),
  height: z.number().int().nonnegative().optional(),
  /** Fail-closed redaction gate: numbered marks ONLY operate on already-redacted screenshots. */
  redacted: z.literal(true),
  redactedBoxes: z.array(RedactionBoxSchema).default(() => []),
  candidates: z.array(NumberedMarkCandidateSchema),
  screenshotRepliesEnabled: z.boolean(),
  textFallback: z.string(),
  promptHinglish: z.string().optional(),
});
export type NumberedMarkScreenshotPayload = z.infer<
  typeof NumberedMarkScreenshotPayloadSchema
>;

// ============================================================================
// Task, Approval, Handover, Models, Keys, Cost Guard, Audit & Kill Switch
// ============================================================================

export const DesktopTaskSourceSchema = z.enum([
  "tauri",
  "telegram",
  "voice",
  "cli",
]);
export type DesktopTaskSource = z.infer<typeof DesktopTaskSourceSchema>;

export const DesktopTaskStateSchema = z.enum([
  "queued",
  "running",
  "waiting_approval",
  "waiting_handover",
  "completed",
  "blocked",
  "stopped",
  "failed",
]);
export type DesktopTaskState = z.infer<typeof DesktopTaskStateSchema>;

export const DesktopTaskStepSchema = z.object({
  taskId: z.string().min(1),
  stepIndex: z.number().int().nonnegative(),
  phase: z.enum([
    "observe",
    "plan",
    "policy",
    "act",
    "verify",
    "handover",
    "clarify",
    "system",
  ]),
  summary: z.string(),
  actionType: z.string().optional(),
  provider: z.string().optional(),
  modelId: z.string().optional(),
  isLocal: z.boolean().optional(),
  tier: SafetyTierSchema.optional(),
  handoverReason: HandoverReasonSchema.optional(),
  redactedScreenshotBase64: z.string().optional(),
  timestamp: z.string().min(1),
});
export type DesktopTaskStep = z.infer<typeof DesktopTaskStepSchema>;

export const DesktopTaskSummarySchema = z.object({
  taskId: z.string().min(1),
  command: z.string().min(1),
  source: DesktopTaskSourceSchema,
  status: DesktopTaskStateSchema,
  mode: AgentRunModeSchema.optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().optional(),
  stepsTaken: z.number().int().nonnegative().default(0),
  localSteps: z.number().int().nonnegative().default(0),
  cloudSteps: z.number().int().nonnegative().default(0),
  replyHinglish: z.string().optional(),
  error: z.string().optional(),
  upgradeTip: z.string().optional(),
});
export type DesktopTaskSummary = z.infer<typeof DesktopTaskSummarySchema>;

export const DesktopTaskDetailSchema = DesktopTaskSummarySchema.extend({
  envelope: TaskEnvelopeSchema.optional(),
  steps: z.array(DesktopTaskStepSchema).default(() => []),
  usage: AgentUsageSummarySchema.optional(),
  lastRedactedScreenshotBase64: z.string().optional(),
  extractedData: z.record(z.string(), z.unknown()).optional(),
});
export type DesktopTaskDetail = z.infer<typeof DesktopTaskDetailSchema>;

export const DesktopApprovalChannelSchema = z.enum([
  "tauri",
  "telegram",
  "voice",
]);
export type DesktopApprovalChannel = z.infer<
  typeof DesktopApprovalChannelSchema
>;

export const DesktopApprovalTierSchema = z.enum(["T2", "T3"]);
export type DesktopApprovalTier = z.infer<typeof DesktopApprovalTierSchema>;

export const DesktopApprovalStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "expired",
  "cancelled",
]);
export type DesktopApprovalStatus = z.infer<typeof DesktopApprovalStatusSchema>;

export const DesktopApprovalItemSchema = z.object({
  approvalId: z.string().min(1),
  taskId: z.string().min(1),
  stepId: z.string().optional(),
  tier: DesktopApprovalTierSchema,
  action: ActionSchema,
  reason: z.string().min(1),
  summaryHinglish: z.string().min(1),
  targetDescription: z.string().optional(),
  domainOrApp: z.string().optional(),
  url: z.string().optional(),
  voiceAllowed: z.boolean(),
  requiresFreshConfirmation: z.boolean(),
  nonce: z.string().min(1),
  status: DesktopApprovalStatusSchema,
  createdAt: z.string().min(1),
  resolvedAt: z.string().optional(),
  resolvedChannel: DesktopApprovalChannelSchema.optional(),
  resolvedBy: z.string().optional(),
});
export type DesktopApprovalItem = z.infer<typeof DesktopApprovalItemSchema>;

export const DesktopHandoverStatusSchema = z.enum([
  "waiting",
  "continued",
  "aborted",
]);
export type DesktopHandoverStatus = z.infer<typeof DesktopHandoverStatusSchema>;

export const DesktopHandoverItemSchema = z.object({
  handoverId: z.string().min(1),
  taskId: z.string().min(1),
  reason: HandoverReasonSchema,
  message: z.string().min(1),
  messageHinglish: z.string().min(1),
  url: z.string().optional(),
  windowTitle: z.string().optional(),
  status: DesktopHandoverStatusSchema,
  createdAt: z.string().min(1),
  resolvedAt: z.string().optional(),
});
export type DesktopHandoverItem = z.infer<typeof DesktopHandoverItemSchema>;

export const ModelDownloadStateSchema = z.enum([
  "idle",
  "queued",
  "downloading",
  "verifying",
  "completed",
  "failed",
  "cancelled",
]);
export type ModelDownloadState = z.infer<typeof ModelDownloadStateSchema>;

export const ModelDownloadStatusSchema = z.object({
  modelId: z.string().min(1),
  state: ModelDownloadStateSchema,
  bytesDownloaded: z.number().int().nonnegative().default(0),
  totalBytes: z.number().int().nonnegative().optional(),
  progressPct: z.number().min(0).max(100).optional(),
  filePath: z.string().optional(),
  error: z.string().optional(),
  updatedAt: z.string().min(1),
});
export type ModelDownloadStatus = z.infer<typeof ModelDownloadStatusSchema>;

export const ModelLicenseAcceptanceSchema = z.object({
  modelId: z.string().min(1),
  licenseBadge: z.string().min(1),
  licenseUrl: z.string().url(),
  acceptedAt: z.string().min(1),
});
export type ModelLicenseAcceptance = z.infer<
  typeof ModelLicenseAcceptanceSchema
>;

export const ModelCatalogItemSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  hfRepo: z.string().min(1),
  ggufFile: z.string().min(1),
  mmprojFile: z.string().optional(),
  roles: z.array(z.enum(["fast", "planner", "vision"])),
  minTier: z.enum(["lite", "standard"]),
  approxRamGb: z.string().min(1),
  approxDownloadGb: z.string().min(1),
  licenseBadge: z.string().min(1),
  licenseUrl: z.string().url(),
  isOsiOpenSource: z.boolean(),
  requiresDownloadAcceptance: z.boolean(),
  notes: z.string(),
  licenseAccepted: z.boolean(),
  licenseAcceptedAt: z.string().optional(),
  /** True when OSI-licensed or one-time license acceptance has been recorded. */
  downloadReady: z.boolean(),
  installed: z.boolean(),
  localPath: z.string().optional(),
  downloadStatus: ModelDownloadStatusSchema.optional(),
});
export type ModelCatalogItem = z.infer<typeof ModelCatalogItemSchema>;

export const LocalGgufSelectionSchema = z.object({
  filePath: z.string().min(1),
  fileName: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  role: BrainRoleSchema.optional(),
  modelSpec: ModelSpecSchema,
  /** Architecture Decisions / §11 #5: zero license gate for user-supplied GGUFs already on disk. */
  licenseGateBypassed: z.literal(true),
  selectedAt: z.string().min(1),
});
export type LocalGgufSelection = z.infer<typeof LocalGgufSelectionSchema>;

export const ProviderKeySourceSchema = z.enum(["vault", "env", "none"]);
export type ProviderKeySource = z.infer<typeof ProviderKeySourceSchema>;

/** Masked metadata ONLY — raw API keys MUST NEVER be returned over RPC. */
export const ProviderKeyMetadataSchema = z.object({
  provider: ProviderIdSchema,
  displayName: z.string().min(1),
  configured: z.boolean(),
  source: ProviderKeySourceSchema,
  maskedPreview: z.string().nullable(),
  updatedAt: z.string().nullable().optional(),
  isCustom: z.boolean().default(false),
});
export type ProviderKeyMetadata = z.infer<typeof ProviderKeyMetadataSchema>;

export const UpgradeTipReasonSchema = z.enum([
  "first_local_completion",
  "local_planner_struggled",
]);
export type UpgradeTipReason = z.infer<typeof UpgradeTipReasonSchema>;

export const UpgradeTipStatusSchema = z.object({
  visible: z.boolean(),
  dismissed: z.boolean(),
  dismissedAt: z.string().nullable(),
  shownCount: z.number().int().nonnegative(),
  reason: UpgradeTipReasonSchema.nullable(),
  message: z.string().min(1).default(UPGRADE_TIP_COPY),
  hasCloudKeys: z.boolean(),
  triggeredAt: z.string().nullable(),
});
export type UpgradeTipStatus = z.infer<typeof UpgradeTipStatusSchema>;

export const KillSwitchSourceSchema = z.enum([
  "tauri",
  "hotkey",
  "telegram",
  "voice",
  "ipc",
  "stop_event",
  "cli",
]);
export type KillSwitchSource = z.infer<typeof KillSwitchSourceSchema>;

export const KillSwitchResultSchema = z.object({
  triggered: z.boolean(),
  source: KillSwitchSourceSchema,
  reason: z.string().min(1),
  cancelledTasks: z.number().int().nonnegative(),
  terminatedChildren: z.number().int().nonnegative(),
  jobObjectClosed: z.boolean(),
  durationMs: z.number().nonnegative(),
  timestamp: z.string().min(1),
});
export type KillSwitchResult = z.infer<typeof KillSwitchResultSchema>;

export const CoreStatusSchema = z.object({
  version: z.string().min(1),
  pid: z.number().int().positive(),
  uptimeMs: z.number().nonnegative(),
  pipeName: z.string().min(1),
  stopEventName: z.string().min(1),
  pipeDaclCurrentUserOnly: z.boolean(),
  killSwitchArmed: z.boolean(),
  localOnlyMode: z.boolean(),
  configuredCloudProviders: z.array(z.string()).default(() => []),
  hardwareTier: ResolvedHardwareTierSchema,
  activeTasks: z.number().int().nonnegative(),
  pendingApprovals: z.number().int().nonnegative(),
  pendingHandovers: z.number().int().nonnegative(),
  desktopLocked: z.boolean(),
  desktopLockedMessage: z.string().default(DESKTOP_LOCKED_MESSAGE_HINGLISH),
  nativeHost: NativeHostHealthSchema.nullable(),
  telegramConnected: z.boolean(),
  startedAt: z.string().min(1),
});
export type CoreStatus = z.infer<typeof CoreStatusSchema>;

export const AuditSummaryItemSchema = z.object({
  taskId: z.string().min(1),
  startedAt: z.string().min(1),
  endedAt: z.string().min(1),
  eventCount: z.number().int().nonnegative(),
  providers: z.array(z.string()),
  models: z.array(z.string()),
  localSteps: z.number().int().nonnegative(),
  cloudSteps: z.number().int().nonnegative(),
  maxTier: SafetyTierSchema.optional(),
  status: z.string().optional(),
  summary: z.string(),
  unapprovedHighTierCount: z.number().int().nonnegative(),
});
export type AuditSummaryItem = z.infer<typeof AuditSummaryItemSchema>;

// ============================================================================
// JSON-RPC 2.0 Method Params & Result Schemas (All 32 Methods)
// ============================================================================

const EmptyParamsSchema = z.object({}).strict().optional().default({});

export const CoreStatusParamsSchema = EmptyParamsSchema;
export const CoreStatusResultSchema = CoreStatusSchema;

export const CorePingParamsSchema = EmptyParamsSchema;
export const CorePingResultSchema = z.object({
  pong: z.literal(true),
  pid: z.number().int().positive(),
  timestamp: z.string().min(1),
});

export const TaskSubmitParamsSchema = z.object({
  command: z.string().min(1),
  source: DesktopTaskSourceSchema.default("tauri"),
  mode: z.enum(["auto", "recipe", "open_ended"]).optional(),
  startUrl: z.string().url().optional(),
  allowedDomains: z.array(z.string().min(1)).optional(),
  allowLoopback: z.boolean().optional(),
  maxTier: SafetyTierSchema.optional(),
  requiresDesktop: z.boolean().optional(),
});
export const TaskSubmitResultSchema = z.object({
  task: DesktopTaskSummarySchema,
  refusedDueToLock: z.boolean().optional(),
  messageHinglish: z.string().optional(),
});

export const TaskCancelParamsSchema = z.object({
  taskId: z.string().min(1),
  reason: z.string().min(1).optional(),
});
export const TaskCancelResultSchema = z.object({
  taskId: z.string().min(1),
  cancelled: z.boolean(),
  status: DesktopTaskStateSchema.optional(),
});

export const TaskListParamsSchema = z
  .object({
    limit: z.number().int().positive().max(200).optional(),
    status: DesktopTaskStateSchema.optional(),
  })
  .optional()
  .default({});
export const TaskListResultSchema = z.object({
  tasks: z.array(DesktopTaskSummarySchema),
});

export const TaskGetParamsSchema = z.object({
  taskId: z.string().min(1),
});
export const TaskGetResultSchema = z.object({
  task: DesktopTaskDetailSchema.nullable(),
});

export const ApprovalListParamsSchema = z
  .object({
    includeResolved: z.boolean().optional().default(false),
  })
  .optional()
  .default({ includeResolved: false });
export const ApprovalListResultSchema = z.object({
  approvals: z.array(DesktopApprovalItemSchema),
});

export const ApprovalRespondParamsSchema = z
  .object({
    approvalId: z.string().min(1),
    approved: z.boolean(),
    channel: DesktopApprovalChannelSchema,
    /** Optional tier echoed by caller; Core always validates against the stored approval's tier as well. */
    tier: DesktopApprovalTierSchema.optional(),
    /** Required when channel === "voice" on T2 (push-to-talk only, §5.4). */
    pushToTalkVerified: z.boolean().optional(),
    /** Required for T3 fresh UI/Telegram confirmation (§5.4). */
    freshConfirmation: z.boolean().optional(),
    nonce: z.string().min(1).optional(),
    reason: z.string().optional(),
    actorId: z.string().optional(),
  })
  .superRefine((val, ctx) => {
    // §5.4 Hard Invariant: T3 NEVER accepts voice alone.
    if (val.approved && val.tier === "T3" && val.channel === "voice") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["channel"],
        message: T3_VOICE_REFUSAL_MESSAGE_HINGLISH,
      });
    }
  });
export const ApprovalRespondResultSchema = z.object({
  accepted: z.boolean(),
  approval: DesktopApprovalItemSchema.nullable(),
  error: z.string().optional(),
  errorCode: z.number().int().optional(),
});

export const HandoverListParamsSchema = z
  .object({
    includeResolved: z.boolean().optional().default(false),
  })
  .optional()
  .default({ includeResolved: false });
export const HandoverListResultSchema = z.object({
  handovers: z.array(DesktopHandoverItemSchema),
});

export const HandoverContinueParamsSchema = z.object({
  handoverId: z.string().min(1),
  action: z.enum(["continue", "abort"]).default("continue"),
});
export const HandoverContinueResultSchema = z.object({
  ok: z.boolean(),
  handover: DesktopHandoverItemSchema.nullable(),
});

export const ModelsCatalogParamsSchema = EmptyParamsSchema;
export const ModelsCatalogResultSchema = z.object({
  models: z.array(ModelCatalogItemSchema),
  customLocalGgufs: z.array(LocalGgufSelectionSchema).default(() => []),
  modelsDir: z.string().min(1),
});

export const ModelsAcceptLicenseParamsSchema = z.object({
  modelId: z.string().min(1),
  accepted: z.literal(true),
});
export const ModelsAcceptLicenseResultSchema = z.object({
  acceptance: ModelLicenseAcceptanceSchema,
  model: ModelCatalogItemSchema,
});

export const ModelsSelectLocalGgufParamsSchema = z.object({
  filePath: z.string().min(1),
  role: BrainRoleSchema.optional(),
  alias: z.string().min(1).optional(),
});
export const ModelsSelectLocalGgufResultSchema = z.object({
  selection: LocalGgufSelectionSchema,
  updatedBrain: BrainConfigSchema,
});

export const ModelsDownloadStatusParamsSchema = z
  .object({
    modelId: z.string().min(1).optional(),
  })
  .optional()
  .default({});
export const ModelsDownloadStatusResultSchema = z.object({
  downloads: z.array(ModelDownloadStatusSchema),
});

export const BrainGetConfigParamsSchema = EmptyParamsSchema;
export const BrainGetConfigResultSchema = z.object({
  brain: BrainConfigSchema,
  local: LocalConfigSchema,
  customProviders: z.record(z.string(), CustomProviderConfigSchema),
  hardwareTier: HardwareTierSchema,
  resolvedTier: ResolvedHardwareTierSchema,
  localOnlyMode: z.boolean(),
  configuredCloudProviders: z.array(z.string()),
});

export const BrainSetRoleParamsSchema = z.object({
  role: BrainRoleSchema,
  model: z.union([ModelSpecSchema, z.literal("ask-user")]),
});
export const BrainSetRoleResultSchema = z.object({
  brain: BrainConfigSchema,
  localOnlyMode: z.boolean(),
});

export const KeysListParamsSchema = EmptyParamsSchema;
export const KeysListResultSchema = z.object({
  keys: z.array(ProviderKeyMetadataSchema),
  localOnlyMode: z.boolean(),
});

export const KeysSetParamsSchema = z.object({
  provider: ProviderIdSchema,
  apiKey: z.string().min(1),
});
export const KeysSetResultSchema = z.object({
  provider: ProviderIdSchema,
  configured: z.literal(true),
  maskedPreview: z.string().min(1),
  localOnlyMode: z.boolean(),
});

export const KeysDeleteParamsSchema = z.object({
  provider: ProviderIdSchema,
});
export const KeysDeleteResultSchema = z.object({
  provider: ProviderIdSchema,
  deleted: z.boolean(),
  localOnlyMode: z.boolean(),
});

export const CostGuardGetParamsSchema = EmptyParamsSchema;
export const CostGuardGetResultSchema = z.object({
  costGuard: CostGuardConfigSchema,
  todayTokens: z.number().int().nonnegative().default(0),
  todayInr: z.number().nonnegative().default(0),
});

export const CostGuardSetParamsSchema = z.object({
  enabled: z.boolean().optional(),
  daily_token_cap: z.number().int().positive().optional(),
  daily_inr_cap: z.number().positive().optional(),
});
export const CostGuardSetResultSchema = z.object({
  costGuard: CostGuardConfigSchema,
});

export const TelegramStatusParamsSchema = EmptyParamsSchema;
export const TelegramStatusResultSchema = TelegramStatusSchema;

export const TelegramPairStartParamsSchema = z
  .object({
    botUsername: z.string().min(1).optional(),
    ttlSeconds: z.number().int().min(30).max(3600).optional(),
  })
  .optional()
  .default({});
export const TelegramPairStartResultSchema = z.object({
  pairing: TelegramPairingTokenPayloadSchema,
  privacyNotice: z.string().min(1),
});

export const TelegramUnpairParamsSchema = z.object({
  telegramUserId: z.string().min(1),
});
export const TelegramUnpairResultSchema = z.object({
  telegramUserId: z.string().min(1),
  unpaired: z.boolean(),
});

export const TelegramSetScreenshotsParamsSchema = z.object({
  enabled: z.boolean(),
  telegramUserId: z.string().min(1).optional(),
});
export const TelegramSetScreenshotsResultSchema = z.object({
  screenshotRepliesEnabled: z.boolean(),
  telegramUserId: z.string().optional(),
});

export const KillSwitchTriggerParamsSchema = z
  .object({
    source: KillSwitchSourceSchema.default("ipc"),
    reason: z.string().min(1).default("User requested emergency stop"),
    shutdownDaemon: z.boolean().default(false),
  })
  .optional()
  .default({
    source: "ipc",
    reason: "User requested emergency stop",
    shutdownDaemon: false,
  });
export const KillSwitchTriggerResultSchema = KillSwitchResultSchema;

export const AuditListParamsSchema = z
  .object({
    limit: z.number().int().positive().max(200).optional().default(25),
  })
  .optional()
  .default({ limit: 25 });
export const AuditListResultSchema = z.object({
  tasks: z.array(AuditSummaryItemSchema),
});

export const AuditShowParamsSchema = z.object({
  taskId: z.string().min(1),
});
export const AuditShowResultSchema = z.object({
  taskId: z.string().min(1),
  entries: z.array(AuditEntrySchema),
});

export const UpgradeTipStatusParamsSchema = EmptyParamsSchema;
export const UpgradeTipStatusResultSchema = UpgradeTipStatusSchema;

export const UpgradeTipDismissParamsSchema = EmptyParamsSchema;
export const UpgradeTipDismissResultSchema = UpgradeTipStatusSchema;

export const TierDetectParamsSchema = z
  .object({
    override: HardwareTierSchema.optional(),
  })
  .optional()
  .default({});
export const TierDetectResultSchema = HardwareTierReportSchema;

export const ServiceStatusParamsSchema = z
  .object({
    taskName: z.string().min(1).optional(),
  })
  .optional()
  .default({});
export const ServiceStatusResultSchema = TaskSchedulerStatusSchema;

// ============================================================================
// Method Registry & Strong Type Map
// ============================================================================

export const DESKTOP_RPC_METHODS = [
  "core.status",
  "core.ping",
  "task.submit",
  "task.cancel",
  "task.list",
  "task.get",
  "approval.list",
  "approval.respond",
  "handover.list",
  "handover.continue",
  "models.catalog",
  "models.accept_license",
  "models.select_local_gguf",
  "models.download_status",
  "brain.get_config",
  "brain.set_role",
  "keys.list",
  "keys.set",
  "keys.delete",
  "cost_guard.get",
  "cost_guard.set",
  "telegram.status",
  "telegram.pair_start",
  "telegram.unpair",
  "telegram.set_screenshots",
  "kill_switch.trigger",
  "audit.list",
  "audit.show",
  "upgrade_tip.status",
  "upgrade_tip.dismiss",
  "tier.detect",
  "service.status",
] as const;

export const DesktopRpcMethodSchema = z.enum(DESKTOP_RPC_METHODS);
export type DesktopRpcMethod = z.infer<typeof DesktopRpcMethodSchema>;

export const DESKTOP_RPC_SCHEMAS = {
  "core.status": {
    params: CoreStatusParamsSchema,
    result: CoreStatusResultSchema,
  },
  "core.ping": {
    params: CorePingParamsSchema,
    result: CorePingResultSchema,
  },
  "task.submit": {
    params: TaskSubmitParamsSchema,
    result: TaskSubmitResultSchema,
  },
  "task.cancel": {
    params: TaskCancelParamsSchema,
    result: TaskCancelResultSchema,
  },
  "task.list": {
    params: TaskListParamsSchema,
    result: TaskListResultSchema,
  },
  "task.get": {
    params: TaskGetParamsSchema,
    result: TaskGetResultSchema,
  },
  "approval.list": {
    params: ApprovalListParamsSchema,
    result: ApprovalListResultSchema,
  },
  "approval.respond": {
    params: ApprovalRespondParamsSchema,
    result: ApprovalRespondResultSchema,
  },
  "handover.list": {
    params: HandoverListParamsSchema,
    result: HandoverListResultSchema,
  },
  "handover.continue": {
    params: HandoverContinueParamsSchema,
    result: HandoverContinueResultSchema,
  },
  "models.catalog": {
    params: ModelsCatalogParamsSchema,
    result: ModelsCatalogResultSchema,
  },
  "models.accept_license": {
    params: ModelsAcceptLicenseParamsSchema,
    result: ModelsAcceptLicenseResultSchema,
  },
  "models.select_local_gguf": {
    params: ModelsSelectLocalGgufParamsSchema,
    result: ModelsSelectLocalGgufResultSchema,
  },
  "models.download_status": {
    params: ModelsDownloadStatusParamsSchema,
    result: ModelsDownloadStatusResultSchema,
  },
  "brain.get_config": {
    params: BrainGetConfigParamsSchema,
    result: BrainGetConfigResultSchema,
  },
  "brain.set_role": {
    params: BrainSetRoleParamsSchema,
    result: BrainSetRoleResultSchema,
  },
  "keys.list": {
    params: KeysListParamsSchema,
    result: KeysListResultSchema,
  },
  "keys.set": {
    params: KeysSetParamsSchema,
    result: KeysSetResultSchema,
  },
  "keys.delete": {
    params: KeysDeleteParamsSchema,
    result: KeysDeleteResultSchema,
  },
  "cost_guard.get": {
    params: CostGuardGetParamsSchema,
    result: CostGuardGetResultSchema,
  },
  "cost_guard.set": {
    params: CostGuardSetParamsSchema,
    result: CostGuardSetResultSchema,
  },
  "telegram.status": {
    params: TelegramStatusParamsSchema,
    result: TelegramStatusResultSchema,
  },
  "telegram.pair_start": {
    params: TelegramPairStartParamsSchema,
    result: TelegramPairStartResultSchema,
  },
  "telegram.unpair": {
    params: TelegramUnpairParamsSchema,
    result: TelegramUnpairResultSchema,
  },
  "telegram.set_screenshots": {
    params: TelegramSetScreenshotsParamsSchema,
    result: TelegramSetScreenshotsResultSchema,
  },
  "kill_switch.trigger": {
    params: KillSwitchTriggerParamsSchema,
    result: KillSwitchTriggerResultSchema,
  },
  "audit.list": {
    params: AuditListParamsSchema,
    result: AuditListResultSchema,
  },
  "audit.show": {
    params: AuditShowParamsSchema,
    result: AuditShowResultSchema,
  },
  "upgrade_tip.status": {
    params: UpgradeTipStatusParamsSchema,
    result: UpgradeTipStatusResultSchema,
  },
  "upgrade_tip.dismiss": {
    params: UpgradeTipDismissParamsSchema,
    result: UpgradeTipDismissResultSchema,
  },
  "tier.detect": {
    params: TierDetectParamsSchema,
    result: TierDetectResultSchema,
  },
  "service.status": {
    params: ServiceStatusParamsSchema,
    result: ServiceStatusResultSchema,
  },
} as const;

export type DesktopRpcParams<M extends DesktopRpcMethod> = z.input<
  (typeof DESKTOP_RPC_SCHEMAS)[M]["params"]
>;

export type DesktopRpcParsedParams<M extends DesktopRpcMethod> = z.infer<
  (typeof DESKTOP_RPC_SCHEMAS)[M]["params"]
>;

export type DesktopRpcResult<M extends DesktopRpcMethod> = z.infer<
  (typeof DESKTOP_RPC_SCHEMAS)[M]["result"]
>;

// ============================================================================
// Core Event / Notification Payloads (JSON-RPC 2.0 Notifications)
// ============================================================================

export const CORE_EVENT_TYPES = [
  "task_step",
  "approval_requested",
  "approval_resolved",
  "handover_requested",
  "kill_switch_triggered",
  "upgrade_tip_available",
  "telegram_status_changed",
  "host_status_changed",
] as const;

export const CoreEventTypeSchema = z.enum(CORE_EVENT_TYPES);
export type CoreEventType = z.infer<typeof CoreEventTypeSchema>;

export const CoreEventPayloadSchema = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("task_step"),
    timestamp: z.string().min(1),
    data: DesktopTaskStepSchema,
  }),
  z.object({
    event: z.literal("approval_requested"),
    timestamp: z.string().min(1),
    data: DesktopApprovalItemSchema,
  }),
  z.object({
    event: z.literal("approval_resolved"),
    timestamp: z.string().min(1),
    data: DesktopApprovalItemSchema,
  }),
  z.object({
    event: z.literal("handover_requested"),
    timestamp: z.string().min(1),
    data: DesktopHandoverItemSchema,
  }),
  z.object({
    event: z.literal("kill_switch_triggered"),
    timestamp: z.string().min(1),
    data: KillSwitchResultSchema,
  }),
  z.object({
    event: z.literal("upgrade_tip_available"),
    timestamp: z.string().min(1),
    data: UpgradeTipStatusSchema,
  }),
  z.object({
    event: z.literal("telegram_status_changed"),
    timestamp: z.string().min(1),
    data: TelegramStatusSchema,
  }),
  z.object({
    event: z.literal("host_status_changed"),
    timestamp: z.string().min(1),
    data: NativeHostHealthSchema,
  }),
]);
export type CoreEventPayload = z.infer<typeof CoreEventPayloadSchema>;

export const CoreEventNotificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.literal("core.event"),
  params: CoreEventPayloadSchema,
});
export type CoreEventNotification = z.infer<typeof CoreEventNotificationSchema>;
