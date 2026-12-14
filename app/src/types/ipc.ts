/**
 * Karta Desktop RPC & UI domain types aligned with `@anvikta-labs/karta-shared`
 * (`packages/shared/src/desktop-rpc.ts` & `packages/shared/src/models.ts`).
 */

export const CORE_PIPE_PREFIX = "\\\\.\\pipe\\karta-core-" as const;
export const DEFAULT_CORE_PIPE_NAME = "\\\\.\\pipe\\karta-core-default" as const;
export const DEFAULT_STOP_EVENT_NAME = "Local\\karta-stop-default" as const;
export const KILL_SWITCH_HARD_TIMEOUT_MS = 2_000 as const;

/** Exact one-time non-blocking upgrade tip copy from architecture-v6.1.md §2.3. */
export const UPGRADE_TIP_COPY =
  "Task complete ✅ using your local model. Adding a frontier model (Gemini, DeepSeek, OpenAI…) gives better results on complex tasks. `karta keys set <provider>`" as const;

/** Exact CAPTCHA handover reply from architecture-v6.1.md §5.1. */
export const CAPTCHA_HANDOVER_MESSAGE_HINGLISH =
  "Is page par CAPTCHA hai — PC par aap khud bharein, phir 'continue' bhejein." as const;

/** Exact locked-PC reply from architecture-v6.1.md §1.1. */
export const DESKTOP_LOCKED_MESSAGE_HINGLISH =
  "PC locked hai — desktop actions ke liye unlock karein." as const;

/** Exact Telegram privacy notice from architecture-v6.1.md §5.5. */
export const TELEGRAM_PRIVACY_NOTICE_TEXT =
  "Telegram is not local: voice notes, screenshots, and replies pass through Telegram's servers. Vault values are redacted before sending and screenshot replies can be disabled." as const;

/** Exact T3 voice refusal copy from architecture-v6.1.md §5.4. */
export const T3_VOICE_REFUSAL_MESSAGE_HINGLISH =
  "T3 approval ke liye sirf voice kaafi nahi hai — kripya Karta UI ya Telegram button se confirm karein." as const;

export const T3_UI_APPROVAL_NOTICE =
  "UI or Telegram confirmation required — voice approval disabled" as const;

export const LOCAL_ONLY_ZERO_CLOUD_BADGE =
  "No API keys = 100% local, zero cloud calls" as const;

export type NavSection = "chat" | "live" | "approvals" | "models" | "keys";
export type ResolvedHardwareTier = "lite" | "standard" | "gpu";
export type HardwareTier = "auto" | ResolvedHardwareTier;
export type SafetyTier = "T0" | "T1" | "T2" | "T3";
export type BrainRole = "fast" | "planner" | "vision" | "asr_fallback";
export type ThemePreference = "system" | "light" | "dark";

export interface BuiltInProviderSpec {
  id: string;
  displayName: string;
  envVars: readonly string[];
  exampleModel: string;
  officialDocsUrl: string;
}

export const BUILT_IN_PROVIDERS: readonly BuiltInProviderSpec[] = [
  {
    id: "google",
    displayName: "Google Gemini",
    envVars: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"],
    exampleModel: "google:gemini-3.8-flash",
    officialDocsUrl: "https://ai.google.dev/",
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    envVars: ["DEEPSEEK_API_KEY"],
    exampleModel: "deepseek:deepseek-chat",
    officialDocsUrl: "https://platform.deepseek.com/",
  },
  {
    id: "openai",
    displayName: "OpenAI",
    envVars: ["OPENAI_API_KEY"],
    exampleModel: "openai:gpt-5-mini",
    officialDocsUrl: "https://platform.openai.com/",
  },
  {
    id: "anthropic",
    displayName: "Anthropic Claude",
    envVars: ["ANTHROPIC_API_KEY"],
    exampleModel: "anthropic:claude-sonnet-4-6",
    officialDocsUrl: "https://console.anthropic.com/",
  },
  {
    id: "mistral",
    displayName: "Mistral AI",
    envVars: ["MISTRAL_API_KEY"],
    exampleModel: "mistral:mistral-small-latest",
    officialDocsUrl: "https://console.mistral.ai/",
  },
  {
    id: "groq",
    displayName: "Groq",
    envVars: ["GROQ_API_KEY"],
    exampleModel: "groq:llama-3.3-70b-versatile",
    officialDocsUrl: "https://console.groq.com/",
  },
  {
    id: "xai",
    displayName: "xAI Grok",
    envVars: ["XAI_API_KEY"],
    exampleModel: "xai:grok-3-mini",
    officialDocsUrl: "https://console.x.ai/",
  },
] as const;

export interface LiteRamBudget {
  osIdleGb: string;
  edgeGb: string;
  nodeCoreGb: string;
  modelsPeakGb: string;
  unloadIdleSeconds: number;
  closeWebViewOnTrayMinimize: boolean;
}

export interface HardwareTierReport {
  detectedTier: ResolvedHardwareTier;
  effectiveTier: ResolvedHardwareTier;
  overridden: boolean;
  totalRamBytes: number;
  freeRamBytes: number;
  totalRamGb: number;
  freeRamGb: number;
  cpuCores: number;
  gpu: {
    detected: boolean;
    name?: string;
    vendor?: string;
    vramGb?: number;
    backend: "vulkan" | "cuda" | "directml" | "none";
  };
  recommendedCtxSize: number;
  recommendedBrain: {
    fast: string;
    planner: string;
    vision: string;
  };
  ramBudget: LiteRamBudget;
  notes: string[];
  detectedAt: string;
}

export interface CoreStatus {
  version: string;
  pid: number;
  uptimeMs: number;
  pipeName: string;
  stopEventName: string;
  pipeDaclCurrentUserOnly: boolean;
  killSwitchArmed: boolean;
  localOnlyMode: boolean;
  configuredCloudProviders: string[];
  hardwareTier: ResolvedHardwareTier;
  activeTasks: number;
  pendingApprovals: number;
  pendingHandovers: number;
  desktopLocked: boolean;
  desktopLockedMessage: string;
  nativeHost: {
    running: boolean;
    pid?: number;
    restarts?: number;
  } | null;
  telegramConnected: boolean;
  startedAt: string;
}

export interface TaskEnvelopeSummary {
  taskId: string;
  allowedDomains: string[];
  allowedApps: string[];
  allowedTools: string[];
  maxTier: SafetyTier;
  frozenAt: string;
}

export interface DesktopTaskStep {
  taskId: string;
  stepIndex: number;
  phase:
    | "observe"
    | "plan"
    | "policy"
    | "act"
    | "verify"
    | "handover"
    | "clarify"
    | "system";
  summary: string;
  actionType?: string;
  provider?: string;
  modelId?: string;
  isLocal?: boolean;
  tier?: SafetyTier;
  handoverReason?: "otp" | "captcha" | "login" | "payment";
  redactedScreenshotBase64?: string;
  timestamp: string;
}

export interface DesktopTaskSummary {
  taskId: string;
  command: string;
  source: "tauri" | "telegram" | "voice" | "cli";
  status:
    | "queued"
    | "running"
    | "waiting_approval"
    | "waiting_handover"
    | "completed"
    | "blocked"
    | "stopped"
    | "failed";
  mode?: "recipe" | "open_ended";
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  stepsTaken: number;
  localSteps: number;
  cloudSteps: number;
  replyHinglish?: string;
  error?: string;
  upgradeTip?: string;
}

export interface DesktopTaskDetail extends DesktopTaskSummary {
  envelope?: TaskEnvelopeSummary;
  steps: DesktopTaskStep[];
  lastRedactedScreenshotBase64?: string;
}

export interface DesktopApprovalItem {
  approvalId: string;
  taskId: string;
  stepId?: string;
  tier: "T2" | "T3";
  action: {
    type: string;
    target?: string;
    value?: string;
    url?: string;
  };
  reason: string;
  summaryHinglish: string;
  targetDescription?: string;
  domainOrApp?: string;
  url?: string;
  voiceAllowed: boolean;
  requiresFreshConfirmation: boolean;
  nonce: string;
  status: "pending" | "approved" | "rejected" | "expired" | "cancelled";
  createdAt: string;
  resolvedAt?: string;
  resolvedChannel?: "tauri" | "telegram" | "voice";
}

export interface DesktopHandoverItem {
  handoverId: string;
  taskId: string;
  reason: "otp" | "captcha" | "login" | "payment";
  message: string;
  messageHinglish: string;
  url?: string;
  windowTitle?: string;
  status: "waiting" | "continued" | "aborted";
  createdAt: string;
  resolvedAt?: string;
}

export interface ModelDownloadStatus {
  modelId: string;
  state: "idle" | "queued" | "downloading" | "verifying" | "completed" | "failed" | "cancelled";
  bytesDownloaded: number;
  totalBytes?: number;
  progressPct?: number;
  filePath?: string;
  error?: string;
  updatedAt: string;
}

export interface ModelCatalogItem {
  id: string;
  displayName: string;
  hfRepo: string;
  ggufFile: string;
  mmprojFile?: string;
  roles: ("fast" | "planner" | "vision")[];
  minTier: "lite" | "standard";
  approxRamGb: string;
  approxDownloadGb: string;
  licenseBadge: string;
  licenseUrl: string;
  isOsiOpenSource: boolean;
  requiresDownloadAcceptance: boolean;
  notes: string;
  licenseAccepted: boolean;
  licenseAcceptedAt?: string;
  downloadReady: boolean;
  installed: boolean;
  localPath?: string;
  downloadStatus?: ModelDownloadStatus;
}

export interface LocalGgufSelection {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  role?: BrainRole;
  modelSpec: string;
  licenseGateBypassed: true;
  selectedAt: string;
}

export interface BrainConfigState {
  brain: {
    fast: string;
    planner: string;
    vision: string;
    asr_fallback?: string;
  };
  local: {
    baseURL: string;
    model: string;
    ctx_size: "auto" | number;
  };
  customProviders: Record<
    string,
    {
      baseURL: string;
      keyName?: string;
    }
  >;
  hardwareTier: HardwareTier;
  resolvedTier: ResolvedHardwareTier;
  localOnlyMode: boolean;
  configuredCloudProviders: string[];
}

export interface ProviderKeyMetadata {
  provider: string;
  displayName: string;
  configured: boolean;
  source: "vault" | "env" | "none";
  maskedPreview: string | null;
  updatedAt?: string | null;
  isCustom?: boolean;
}

export interface CostGuardState {
  costGuard: {
    enabled: boolean;
    daily_token_cap: number;
    daily_inr_cap: number;
  };
  todayTokens: number;
  todayInr: number;
}

export interface TelegramPairingTokenPayload {
  token: string;
  botUsername: string;
  deepLink: string;
  startCommand: string;
  qrSvg: string;
  qrAscii: string;
  createdAt: string;
  expiresAt: string;
  ttlSeconds: number;
  privacyNotice: string;
}

export interface TelegramPairedDevice {
  telegramUserId: string;
  chatId: string;
  pairedAt: string;
  screenshotRepliesEnabled: boolean;
  label?: string;
  username?: string;
}

export interface TelegramStatus {
  configured: boolean;
  running: boolean;
  botUsername: string | null;
  pairedDevices: TelegramPairedDevice[];
  screenshotRepliesEnabled: boolean;
  privacyNotice: string;
  activePairing?: TelegramPairingTokenPayload | null;
}

export interface UpgradeTipStatus {
  visible: boolean;
  dismissed: boolean;
  dismissedAt: string | null;
  shownCount: number;
  reason: "first_local_completion" | "local_planner_struggled" | null;
  message: string;
  hasCloudKeys: boolean;
  triggeredAt: string | null;
}

export interface KillSwitchReport {
  stageReached: string;
  stopEventSignaled: boolean;
  rpcTriggered: boolean;
  gracefulExit: boolean;
  hardKilled: boolean;
  corePid: number | null;
  elapsedMs: number;
  source: string;
  reason: string;
  error?: string | null;
}

export interface PickedGgufFile {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  licenseGateBypassed: boolean;
}

export interface ShellInfo {
  pipeName: string;
  stopEventName: string;
  killSwitchHotkey: string;
  pttHotkey: string;
  pttActive: boolean;
  lastKnownCorePid: number | null;
  liteRamDestroyOnTray: boolean;
  lifecycle: {
    state: "visible" | "destroyed_in_tray" | "quitting";
    webviewDestroyedCount: number;
    webviewRecreatedCount: number;
  };
}

export interface ChatTimelineMessage {
  id: string;
  role: "user" | "assistant" | "notice";
  text: string;
  source?: "tauri" | "voice" | "telegram";
  noticeKind?: "locked_pc" | "captcha_handover" | "kill_switch";
  modelBadge?: string;
  timestamp: string;
}
