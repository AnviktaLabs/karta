import { invoke } from "@tauri-apps/api/core";
import {
  BUILT_IN_PROVIDERS,
  CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
  DEFAULT_CORE_PIPE_NAME,
  DEFAULT_STOP_EVENT_NAME,
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  T3_VOICE_REFUSAL_MESSAGE_HINGLISH,
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  UPGRADE_TIP_COPY,
  type BrainConfigState,
  type BrainRole,
  type CoreStatus,
  type CostGuardState,
  type DesktopApprovalItem,
  type DesktopHandoverItem,
  type DesktopTaskDetail,
  type DesktopTaskSummary,
  type HardwareTier,
  type HardwareTierReport,
  type KillSwitchReport,
  type LocalGgufSelection,
  type ModelCatalogItem,
  type PickedGgufFile,
  type ProviderKeyMetadata,
  type ResolvedHardwareTier,
  type ShellInfo,
  type TelegramPairingTokenPayload,
  type TelegramStatus,
  type UpgradeTipStatus,
} from "../types/ipc";
import { generatePreviewQrSvg } from "./qrSvg";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && typeof window.__TAURI_INTERNALS__ !== "undefined";
}

export interface KartaClient {
  readonly mode: "tauri" | "preview";
  coreStatus(): Promise<CoreStatus>;
  getShellInfo(): Promise<ShellInfo>;
  tierDetect(override?: HardwareTier): Promise<HardwareTierReport>;
  taskList(): Promise<{ tasks: DesktopTaskSummary[] }>;
  taskGet(taskId: string): Promise<{ task: DesktopTaskDetail | null }>;
  taskSubmit(command: string, source?: "tauri" | "voice"): Promise<{
    task: DesktopTaskSummary;
    refusedDueToLock?: boolean;
    messageHinglish?: string;
  }>;
  approvalList(includeResolved?: boolean): Promise<{ approvals: DesktopApprovalItem[] }>;
  approvalRespond(params: {
    approvalId: string;
    approved: boolean;
    channel: "tauri" | "telegram" | "voice";
    tier?: "T2" | "T3";
    nonce?: string;
    freshConfirmation?: boolean;
    pushToTalkVerified?: boolean;
  }): Promise<{ accepted: boolean; approval: DesktopApprovalItem | null; error?: string }>;
  handoverList(includeResolved?: boolean): Promise<{ handovers: DesktopHandoverItem[] }>;
  handoverContinue(
    handoverId: string,
    action?: "continue" | "abort",
  ): Promise<{ ok: boolean; handover: DesktopHandoverItem | null }>;
  modelsCatalog(): Promise<{
    models: ModelCatalogItem[];
    customLocalGgufs: LocalGgufSelection[];
    modelsDir: string;
  }>;
  modelsAcceptLicense(modelId: string): Promise<{ model: ModelCatalogItem }>;
  modelsSelectLocalGguf(params: {
    filePath: string;
    role?: BrainRole;
    alias?: string;
    sizeBytes?: number;
  }): Promise<{ selection: LocalGgufSelection; updatedBrain: BrainConfigState["brain"] }>;
  modelsStartDownload(modelId: string): Promise<ModelCatalogItem>;
  brainGetConfig(): Promise<BrainConfigState>;
  brainSetRole(role: BrainRole, model: string): Promise<{
    brain: BrainConfigState["brain"];
    localOnlyMode: boolean;
  }>;
  keysList(): Promise<{ keys: ProviderKeyMetadata[]; localOnlyMode: boolean }>;
  keysSet(provider: string, apiKey: string): Promise<{
    provider: string;
    configured: true;
    maskedPreview: string;
    localOnlyMode: boolean;
  }>;
  keysDelete(provider: string): Promise<{
    provider: string;
    deleted: boolean;
    localOnlyMode: boolean;
  }>;
  costGuardGet(): Promise<CostGuardState>;
  costGuardSet(params: {
    enabled?: boolean;
    daily_token_cap?: number;
    daily_inr_cap?: number;
  }): Promise<{ costGuard: CostGuardState["costGuard"] }>;
  telegramStatus(): Promise<TelegramStatus>;
  telegramPairStart(): Promise<{
    pairing: TelegramPairingTokenPayload;
    privacyNotice: string;
  }>;
  telegramUnpair(telegramUserId: string): Promise<{ telegramUserId: string; unpaired: boolean }>;
  telegramSetScreenshots(enabled: boolean): Promise<{ screenshotRepliesEnabled: boolean }>;
  upgradeTipStatus(): Promise<UpgradeTipStatus>;
  upgradeTipDismiss(): Promise<UpgradeTipStatus>;
  triggerKillSwitch(source?: string, reason?: string): Promise<KillSwitchReport>;
  pickLocalGguf(): Promise<PickedGgufFile | null>;
  minimizeToTray(): Promise<void>;
  openExternalUrl(url: string): Promise<void>;
  setDesktopLockedPreview?(locked: boolean): void;
}

class TauriKartaClient implements KartaClient {
  readonly mode = "tauri" as const;

  private rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    return invoke<T>("core_rpc", { method, params: params ?? {} });
  }

  coreStatus() {
    return this.rpc<CoreStatus>("core.status");
  }

  getShellInfo() {
    return invoke<ShellInfo>("get_shell_info");
  }

  tierDetect(override?: HardwareTier) {
    return this.rpc<HardwareTierReport>("tier.detect", override ? { override } : {});
  }

  taskList() {
    return this.rpc<{ tasks: DesktopTaskSummary[] }>("task.list", { limit: 25 });
  }

  taskGet(taskId: string) {
    return this.rpc<{ task: DesktopTaskDetail | null }>("task.get", { taskId });
  }

  taskSubmit(command: string, source: "tauri" | "voice" = "tauri") {
    return this.rpc<{
      task: DesktopTaskSummary;
      refusedDueToLock?: boolean;
      messageHinglish?: string;
    }>("task.submit", { command, source });
  }

  approvalList(includeResolved = false) {
    return this.rpc<{ approvals: DesktopApprovalItem[] }>("approval.list", { includeResolved });
  }

  approvalRespond(params: {
    approvalId: string;
    approved: boolean;
    channel: "tauri" | "telegram" | "voice";
    tier?: "T2" | "T3";
    nonce?: string;
    freshConfirmation?: boolean;
    pushToTalkVerified?: boolean;
  }) {
    return this.rpc<{
      accepted: boolean;
      approval: DesktopApprovalItem | null;
      error?: string;
    }>("approval.respond", params);
  }

  handoverList(includeResolved = false) {
    return this.rpc<{ handovers: DesktopHandoverItem[] }>("handover.list", { includeResolved });
  }

  handoverContinue(handoverId: string, action: "continue" | "abort" = "continue") {
    return this.rpc<{ ok: boolean; handover: DesktopHandoverItem | null }>(
      "handover.continue",
      { handoverId, action },
    );
  }

  modelsCatalog() {
    return this.rpc<{
      models: ModelCatalogItem[];
      customLocalGgufs: LocalGgufSelection[];
      modelsDir: string;
    }>("models.catalog");
  }

  modelsAcceptLicense(modelId: string) {
    return this.rpc<{ model: ModelCatalogItem }>("models.accept_license", {
      modelId,
      accepted: true,
    });
  }

  modelsSelectLocalGguf(params: { filePath: string; role?: BrainRole; alias?: string }) {
    return this.rpc<{ selection: LocalGgufSelection; updatedBrain: BrainConfigState["brain"] }>(
      "models.select_local_gguf",
      params,
    );
  }

  async modelsStartDownload(modelId: string): Promise<ModelCatalogItem> {
    await this.rpc("models.download_status", { modelId });
    const catalog = await this.modelsCatalog();
    const item = catalog.models.find((m) => m.id === modelId);
    if (!item) {
      throw new Error(`Model ${modelId} not found in catalog`);
    }
    return item;
  }

  brainGetConfig() {
    return this.rpc<BrainConfigState>("brain.get_config");
  }

  brainSetRole(role: BrainRole, model: string) {
    return this.rpc<{ brain: BrainConfigState["brain"]; localOnlyMode: boolean }>(
      "brain.set_role",
      { role, model },
    );
  }

  keysList() {
    return this.rpc<{ keys: ProviderKeyMetadata[]; localOnlyMode: boolean }>("keys.list");
  }

  keysSet(provider: string, apiKey: string) {
    return this.rpc<{
      provider: string;
      configured: true;
      maskedPreview: string;
      localOnlyMode: boolean;
    }>("keys.set", { provider, apiKey });
  }

  keysDelete(provider: string) {
    return this.rpc<{ provider: string; deleted: boolean; localOnlyMode: boolean }>(
      "keys.delete",
      { provider },
    );
  }

  costGuardGet() {
    return this.rpc<CostGuardState>("cost_guard.get");
  }

  costGuardSet(params: {
    enabled?: boolean;
    daily_token_cap?: number;
    daily_inr_cap?: number;
  }) {
    return this.rpc<{ costGuard: CostGuardState["costGuard"] }>("cost_guard.set", params);
  }

  telegramStatus() {
    return this.rpc<TelegramStatus>("telegram.status");
  }

  telegramPairStart() {
    return this.rpc<{ pairing: TelegramPairingTokenPayload; privacyNotice: string }>(
      "telegram.pair_start",
      {},
    );
  }

  telegramUnpair(telegramUserId: string) {
    return this.rpc<{ telegramUserId: string; unpaired: boolean }>("telegram.unpair", {
      telegramUserId,
    });
  }

  telegramSetScreenshots(enabled: boolean) {
    return this.rpc<{ screenshotRepliesEnabled: boolean }>("telegram.set_screenshots", {
      enabled,
    });
  }

  upgradeTipStatus() {
    return this.rpc<UpgradeTipStatus>("upgrade_tip.status");
  }

  upgradeTipDismiss() {
    return this.rpc<UpgradeTipStatus>("upgrade_tip.dismiss");
  }

  triggerKillSwitch(source = "tauri", reason = "User clicked Emergency Stop (रुको)") {
    return invoke<KillSwitchReport>("trigger_kill_switch", { source, reason });
  }

  pickLocalGguf() {
    return invoke<PickedGgufFile | null>("pick_local_gguf");
  }

  minimizeToTray() {
    return invoke<void>("minimize_to_tray");
  }

  openExternalUrl(url: string) {
    return invoke<void>("open_external_url", { url });
  }
}

function buildInitialCatalog(): ModelCatalogItem[] {
  return [
    {
      id: "lfm3-1.7b",
      displayName: "LFM3-1.7B (Q4_K_M)",
      hfRepo: "LiquidAI/LFM3-1.7B-GGUF",
      ggufFile: "LFM3-1.7B-Q4_K_M.gguf",
      roles: ["fast", "planner"],
      minTier: "lite",
      approxRamGb: "1.5–2.2 GB",
      approxDownloadGb: "1.1 GB",
      licenseBadge: "LFM Open License v1.0 (custom)",
      licenseUrl: "https://www.liquid.ai/lfm-license",
      isOsiOpenSource: false,
      requiresDownloadAcceptance: true,
      notes:
        "Recommended Lite-tier local model (Hinglish intent + fast local execution on 8 GB CPU).",
      licenseAccepted: false,
      downloadReady: false,
      installed: false,
    },
    {
      id: "lfm3-1.7b-q8",
      displayName: "LFM3-1.7B (Q8_0)",
      hfRepo: "LiquidAI/LFM3-1.7B-GGUF",
      ggufFile: "LFM3-1.7B-Q8_0.gguf",
      roles: ["fast", "planner"],
      minTier: "standard",
      approxRamGb: "2.3–2.8 GB",
      approxDownloadGb: "1.8 GB",
      licenseBadge: "LFM Open License v1.0 (custom)",
      licenseUrl: "https://www.liquid.ai/lfm-license",
      isOsiOpenSource: false,
      requiresDownloadAcceptance: true,
      notes: "Higher-precision quantization for 12–16 GB Standard tier machines.",
      licenseAccepted: false,
      downloadReady: false,
      installed: false,
    },
    {
      id: "gemma-4-e2b",
      displayName: "Gemma 4 E2B (Q4_0 + mmproj Q8_0)",
      hfRepo: "ggml-org/gemma-4-E2B-it-GGUF",
      ggufFile: "gemma-4-E2B-it-Q4_0.gguf",
      mmprojFile: "mmproj-gemma-4-E2B-it-Q8_0.gguf",
      roles: ["vision", "planner"],
      minTier: "standard",
      approxRamGb: "2.5–3.2 GB (on demand)",
      approxDownloadGb: "3.4 GB (model + vision)",
      licenseBadge: "Apache-2.0 (OSI open source)",
      licenseUrl: "https://www.apache.org/licenses/LICENSE-2.0",
      isOsiOpenSource: true,
      requiresDownloadAcceptance: false,
      notes:
        "Standard-tier local vision grounding & planner (Apache-2.0); loaded on demand and unloaded after 120s idle.",
      licenseAccepted: true,
      downloadReady: true,
      installed: false,
    },
    {
      id: "llama-3.2-3b",
      displayName: "Llama 3.2 3B Instruct (Q4_K_M)",
      hfRepo: "bartowski/Llama-3.2-3B-Instruct-GGUF",
      ggufFile: "Llama-3.2-3B-Instruct-Q4_K_M.gguf",
      roles: ["fast", "planner"],
      minTier: "standard",
      approxRamGb: "2.4–3.0 GB",
      approxDownloadGb: "2.0 GB",
      licenseBadge: "Llama 3.2 Community License (custom)",
      licenseUrl: "https://www.llama.com/llama3_2/license/",
      isOsiOpenSource: false,
      requiresDownloadAcceptance: true,
      notes: "Baseline 3B local model candidate for Standard 16 GB systems.",
      licenseAccepted: false,
      downloadReady: false,
      installed: false,
    },
  ];
}

function buildTierReport(tier: ResolvedHardwareTier, overridden: boolean): HardwareTierReport {
  const isLite = tier === "lite";
  const isGpu = tier === "gpu";
  return {
    detectedTier: "lite",
    effectiveTier: tier,
    overridden,
    totalRamBytes: isLite ? 8 * 1024 ** 3 : 16 * 1024 ** 3,
    freeRamBytes: isLite ? 4.4 * 1024 ** 3 : 9.8 * 1024 ** 3,
    totalRamGb: isLite ? 8.0 : 16.0,
    freeRamGb: isLite ? 4.4 : 9.8,
    cpuCores: isLite ? 4 : 8,
    gpu: isGpu
      ? {
          detected: true,
          name: "NVIDIA GeForce RTX 4060 Laptop GPU",
          vendor: "NVIDIA",
          vramGb: 8.0,
          backend: "cuda",
        }
      : {
          detected: false,
          backend: "none",
        },
    recommendedCtxSize: isLite ? 8192 : 16384,
    recommendedBrain: isLite
      ? {
          fast: "local:lfm3-1.7b",
          planner: "local:lfm3-1.7b",
          vision: "ask-user",
        }
      : {
          fast: "local:lfm3-1.7b-q8",
          planner: "local:lfm3-1.7b-q8",
          vision: "local:gemma-4-e2b",
        },
    ramBudget: {
      osIdleGb: "2.5–3.5 GB",
      edgeGb: "0.8–1.5 GB",
      nodeCoreGb: "0.15–0.4 GB",
      modelsPeakGb: isLite ? "1.5–2.5 GB" : "5.0–6.0 GB",
      unloadIdleSeconds: 120,
      closeWebViewOnTrayMinimize: true,
    },
    notes: isLite
      ? [
          "Lite 8 GB tier keeps only LFM3-1.7B resident (ctx_size=8192) and unloads ASR/TTS after 120s idle.",
          "Closing or minimizing to tray destroys WebView2 to reclaim desktop RAM.",
        ]
      : [
          "Standard 16 GB tier enables ctx_size=16384 and on-demand Gemma 4 E2B vision grounding.",
        ],
    detectedAt: "2026-12-13T05:30:00.000Z",
  };
}

/**
 * Deterministic local preview adapter used when `window.__TAURI_INTERNALS__` is absent
 * (browser preview & Vitest UI test suite). Never makes external network requests.
 */
export class PreviewCoreAdapter implements KartaClient {
  readonly mode = "preview" as const;

  private tierReport: HardwareTierReport = buildTierReport("lite", false);
  private desktopLocked = false;
  private killSwitchTriggered = false;
  private tasks: DesktopTaskDetail[];
  private approvals: DesktopApprovalItem[];
  private handovers: DesktopHandoverItem[];
  private catalog: ModelCatalogItem[] = buildInitialCatalog();
  private customGgufs: LocalGgufSelection[] = [];
  private brainState: BrainConfigState;
  private keys: ProviderKeyMetadata[];
  private costGuard: CostGuardState = {
    costGuard: {
      enabled: false,
      daily_token_cap: 500_000,
      daily_inr_cap: 200,
    },
    todayTokens: 0,
    todayInr: 0,
  };
  private telegram: TelegramStatus;
  private upgradeTip: UpgradeTipStatus;

  constructor() {
    this.brainState = {
      brain: {
        fast: "local:lfm3-1.7b",
        planner: "local:lfm3-1.7b",
        vision: "ask-user",
      },
      local: {
        baseURL: "http://127.0.0.1:49214/v1",
        model: "LFM3-1.7B-Q4_K_M.gguf",
        ctx_size: 8192,
      },
      customProviders: {
        openrouter: {
          baseURL: "https://openrouter.ai/api/v1",
          keyName: "OPENROUTER_API_KEY",
        },
        litellm: {
          baseURL: "http://127.0.0.1:4000/v1",
          keyName: "LITELLM_KEY",
        },
      },
      hardwareTier: "auto",
      resolvedTier: "lite",
      localOnlyMode: true,
      configuredCloudProviders: [],
    };

    this.keys = BUILT_IN_PROVIDERS.map((p) => ({
      provider: p.id,
      displayName: p.displayName,
      configured: false,
      source: "none",
      maskedPreview: null,
      updatedAt: null,
      isCustom: false,
    }));

    this.tasks = [
      {
        taskId: "task-irctc-01",
        command: "Kal subah Delhi se Jaipur ki train dekho",
        source: "tauri",
        status: "waiting_handover",
        mode: "recipe",
        createdAt: "2026-12-13T05:40:12.000Z",
        updatedAt: "2026-12-13T05:40:26.000Z",
        stepsTaken: 5,
        localSteps: 5,
        cloudSteps: 0,
        replyHinglish:
          "3 trains mili. 12015 Ajmer Shatabdi 06:05 NDLS, CC ₹755. Login page par CAPTCHA aaya hai — aap PC par bharein.",
        envelope: {
          taskId: "task-irctc-01",
          allowedDomains: ["irctc.co.in", "*.irctc.co.in"],
          allowedApps: ["msedge.exe"],
          allowedTools: ["observe", "navigate", "click", "type", "handover"],
          maxTier: "T1",
          frozenAt: "2026-12-13T05:40:12.400Z",
        },
        steps: [
          {
            taskId: "task-irctc-01",
            stepIndex: 0,
            phase: "policy",
            summary: "Frozen task envelope: irctc.co.in only, max tier T1 (deterministic lock)",
            provider: "local",
            modelId: "lfm3-1.7b",
            isLocal: true,
            tier: "T0",
            timestamp: "2026-12-13T05:40:12.400Z",
          },
          {
            taskId: "task-irctc-01",
            stepIndex: 1,
            phase: "act",
            summary: "Loaded recipe irctc_search and navigated Karta Edge profile to irctc.co.in",
            actionType: "navigate",
            provider: "local",
            modelId: "lfm3-1.7b",
            isLocal: true,
            tier: "T0",
            timestamp: "2026-12-13T05:40:15.100Z",
          },
          {
            taskId: "task-irctc-01",
            stepIndex: 2,
            phase: "act",
            summary: "Filled origin NDLS, destination JP, date tomorrow morning",
            actionType: "type",
            provider: "local",
            modelId: "lfm3-1.7b",
            isLocal: true,
            tier: "T1",
            timestamp: "2026-12-13T05:40:18.800Z",
          },
          {
            taskId: "task-irctc-01",
            stepIndex: 3,
            phase: "verify",
            summary:
              "Observed 3 matching trains; vault secret {{vault:irctc_pass}} masked in DOM & screenshot",
            actionType: "observe",
            provider: "local",
            modelId: "lfm3-1.7b",
            isLocal: true,
            tier: "T0",
            timestamp: "2026-12-13T05:40:22.200Z",
          },
          {
            taskId: "task-irctc-01",
            stepIndex: 4,
            phase: "handover",
            summary: CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
            actionType: "handover",
            provider: "local",
            modelId: "lfm3-1.7b",
            isLocal: true,
            tier: "T1",
            handoverReason: "captcha",
            timestamp: "2026-12-13T05:40:26.000Z",
          },
        ],
      },
      {
        taskId: "task-gst-02",
        command: "GST portal par 27AABCU9603R1ZM ka status check karo",
        source: "tauri",
        status: "completed",
        mode: "recipe",
        createdAt: "2026-12-13T05:24:00.000Z",
        updatedAt: "2026-12-13T05:24:19.000Z",
        completedAt: "2026-12-13T05:24:19.000Z",
        stepsTaken: 4,
        localSteps: 4,
        cloudSteps: 0,
        replyHinglish: "GSTIN 27AABCU9603R1ZM active hai (Regular taxpayer, Maharashtra).",
        upgradeTip: UPGRADE_TIP_COPY,
        envelope: {
          taskId: "task-gst-02",
          allowedDomains: ["gst.gov.in"],
          allowedApps: ["msedge.exe"],
          allowedTools: ["observe", "navigate", "click", "type"],
          maxTier: "T1",
          frozenAt: "2026-12-13T05:24:00.200Z",
        },
        steps: [],
      },
    ];

    this.approvals = [
      {
        approvalId: "appr-t3-irctc",
        taskId: "task-irctc-01",
        tier: "T3",
        action: {
          type: "click",
          target: "Pay ₹755 via UPI",
          url: "https://www.irctc.co.in/nget/payment",
        },
        reason: "Financial payment confirmation on IRCTC (₹755.00)",
        summaryHinglish: "Ajmer Shatabdi (₹755) ke payment page par proceed karna hai.",
        targetDescription: "Proceed to UPI Payment (₹755)",
        domainOrApp: "irctc.co.in",
        url: "https://www.irctc.co.in/nget/payment",
        voiceAllowed: false,
        requiresFreshConfirmation: true,
        nonce: "nonce-t3-94af",
        status: "pending",
        createdAt: "2026-12-13T05:41:02.000Z",
      },
      {
        approvalId: "appr-t2-gst",
        taskId: "task-gst-02",
        tier: "T2",
        action: {
          type: "click",
          target: "Submit GSTR-1 draft",
          url: "https://services.gst.gov.in/services/returns",
        },
        reason: "Consequential portal submission on services.gst.gov.in",
        summaryHinglish: "GSTR-1 summary draft submit karne ki anumati chahiye.",
        targetDescription: "Submit draft form button",
        domainOrApp: "services.gst.gov.in",
        url: "https://services.gst.gov.in/services/returns",
        voiceAllowed: true,
        requiresFreshConfirmation: false,
        nonce: "nonce-t2-31bc",
        status: "pending",
        createdAt: "2026-12-13T05:39:40.000Z",
      },
    ];

    this.handovers = [
      {
        handoverId: "ho-captcha-01",
        taskId: "task-irctc-01",
        reason: "captcha",
        message: "CAPTCHA detected on IRCTC login page. Karta never solves or bypasses anti-bot checks.",
        messageHinglish: CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
        url: "https://www.irctc.co.in/nget/train-search",
        windowTitle: "IRCTC Next Generation eTicketing System — Microsoft Edge",
        status: "waiting",
        createdAt: "2026-12-13T05:40:26.000Z",
      },
    ];

    this.telegram = {
      configured: true,
      running: true,
      botUsername: "karta_local_bot",
      pairedDevices: [
        {
          telegramUserId: "123456789",
          chatId: "123456789",
          pairedAt: "2026-12-12T18:15:00.000Z",
          screenshotRepliesEnabled: true,
          label: "Pixel 8 (Demo)",
          username: "karta_demo",
        },
      ],
      screenshotRepliesEnabled: true,
      privacyNotice: TELEGRAM_PRIVACY_NOTICE_TEXT,
      activePairing: null,
    };

    this.upgradeTip = {
      visible: true,
      dismissed: false,
      dismissedAt: null,
      shownCount: 1,
      reason: "first_local_completion",
      message: UPGRADE_TIP_COPY,
      hasCloudKeys: false,
      triggeredAt: "2026-12-13T05:24:19.000Z",
    };
  }

  setDesktopLockedPreview(locked: boolean) {
    this.desktopLocked = locked;
  }

  private recomputeLocalOnly() {
    const configuredCloud = this.keys.filter((k) => k.configured).map((k) => k.provider);
    this.brainState.configuredCloudProviders = configuredCloud;
    this.brainState.localOnlyMode = configuredCloud.length === 0;
    this.upgradeTip.hasCloudKeys = configuredCloud.length > 0;
    if (configuredCloud.length > 0) {
      this.upgradeTip.visible = false;
    }
  }

  async coreStatus(): Promise<CoreStatus> {
    return {
      version: "0.0.1",
      pid: 18420,
      uptimeMs: 642_000,
      pipeName: DEFAULT_CORE_PIPE_NAME,
      stopEventName: DEFAULT_STOP_EVENT_NAME,
      pipeDaclCurrentUserOnly: true,
      killSwitchArmed: !this.killSwitchTriggered,
      localOnlyMode: this.brainState.localOnlyMode,
      configuredCloudProviders: [...this.brainState.configuredCloudProviders],
      hardwareTier: this.tierReport.effectiveTier,
      activeTasks: this.tasks.filter(
        (t) =>
          t.status === "running" ||
          t.status === "waiting_approval" ||
          t.status === "waiting_handover",
      ).length,
      pendingApprovals: this.approvals.filter((a) => a.status === "pending").length,
      pendingHandovers: this.handovers.filter((h) => h.status === "waiting").length,
      desktopLocked: this.desktopLocked,
      desktopLockedMessage: DESKTOP_LOCKED_MESSAGE_HINGLISH,
      nativeHost: {
        running: !this.killSwitchTriggered,
        pid: 18904,
        restarts: 0,
      },
      telegramConnected: this.telegram.running,
      startedAt: "2026-12-13T05:20:00.000Z",
    };
  }

  async getShellInfo(): Promise<ShellInfo> {
    return {
      pipeName: DEFAULT_CORE_PIPE_NAME,
      stopEventName: DEFAULT_STOP_EVENT_NAME,
      killSwitchHotkey: "Ctrl+Shift+K",
      pttHotkey: "Alt+Space",
      pttActive: false,
      lastKnownCorePid: 18420,
      liteRamDestroyOnTray: true,
      lifecycle: {
        state: "visible",
        webviewDestroyedCount: 0,
        webviewRecreatedCount: 0,
      },
    };
  }

  async tierDetect(override?: HardwareTier): Promise<HardwareTierReport> {
    if (override && override !== "auto") {
      this.tierReport = buildTierReport(override, true);
      this.brainState.hardwareTier = override;
      this.brainState.resolvedTier = override;
      this.brainState.local.ctx_size = override === "lite" ? 8192 : 16384;
    } else if (override === "auto") {
      this.tierReport = buildTierReport("lite", false);
      this.brainState.hardwareTier = "auto";
      this.brainState.resolvedTier = "lite";
      this.brainState.local.ctx_size = 8192;
    }
    return { ...this.tierReport };
  }

  async taskList() {
    return {
      tasks: this.tasks.map(({ steps: _s, envelope: _e, ...summary }) => ({ ...summary })),
    };
  }

  async taskGet(taskId: string) {
    const found = this.tasks.find((t) => t.taskId === taskId) ?? null;
    return { task: found ? { ...found, steps: [...found.steps] } : null };
  }

  async taskSubmit(command: string, source: "tauri" | "voice" = "tauri") {
    const lower = command.toLowerCase();
    const isDesktopAction =
      lower.includes("notepad") || lower.includes("explorer") || lower.includes("desktop");

    if (this.desktopLocked && isDesktopAction) {
      const blocked: DesktopTaskDetail = {
        taskId: `task-${Date.now()}`,
        command,
        source,
        status: "blocked",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        stepsTaken: 0,
        localSteps: 0,
        cloudSteps: 0,
        replyHinglish: DESKTOP_LOCKED_MESSAGE_HINGLISH,
        steps: [],
      };
      this.tasks.unshift(blocked);
      return {
        task: blocked,
        refusedDueToLock: true,
        messageHinglish: DESKTOP_LOCKED_MESSAGE_HINGLISH,
      };
    }

    const activeModel = this.brainState.brain.fast;
    const isLocal = activeModel.startsWith("local:");
    const [provider, modelName] = activeModel.split(":");
    const modelId = modelName ?? activeModel;
    const taskId = `task-${Date.now()}`;
    const nowIso = new Date().toISOString();
    const newTask: DesktopTaskDetail = {
      taskId,
      command,
      source,
      status: "completed",
      mode: "recipe",
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: nowIso,
      stepsTaken: 2,
      localSteps: isLocal ? 2 : 0,
      cloudSteps: isLocal ? 0 : 2,
      replyHinglish: `Command queued & completed locally via ${activeModel}: "${command}"`,
      envelope: {
        taskId,
        allowedDomains: ["localhost"],
        allowedApps: ["msedge.exe"],
        allowedTools: ["observe", "click", "type"],
        maxTier: "T1",
        frozenAt: nowIso,
      },
      steps: [
        {
          taskId,
          stepIndex: 0,
          phase: "plan",
          summary: `Parsed Hinglish intent using ${activeModel}`,
          provider,
          modelId,
          isLocal,
          tier: "T0",
          timestamp: nowIso,
        },
        {
          taskId,
          stepIndex: 1,
          phase: "verify",
          summary: "Step verified with redacted observation and zero policy violations",
          provider,
          modelId,
          isLocal,
          tier: "T1",
          timestamp: nowIso,
        },
      ],
    };

    this.tasks.unshift(newTask);
    this.killSwitchTriggered = false;
    return { task: newTask };
  }

  async approvalList(includeResolved = false) {
    const items = includeResolved
      ? this.approvals
      : this.approvals.filter((a) => a.status === "pending");
    return { approvals: items.map((a) => ({ ...a })) };
  }

  async approvalRespond(params: {
    approvalId: string;
    approved: boolean;
    channel: "tauri" | "telegram" | "voice";
    tier?: "T2" | "T3";
    nonce?: string;
    freshConfirmation?: boolean;
    pushToTalkVerified?: boolean;
  }) {
    const item = this.approvals.find((a) => a.approvalId === params.approvalId);
    if (!item) {
      return { accepted: false, approval: null, error: "Approval not found" };
    }
    if (params.approved && item.tier === "T3" && params.channel === "voice") {
      return {
        accepted: false,
        approval: { ...item },
        error: T3_VOICE_REFUSAL_MESSAGE_HINGLISH,
      };
    }
    item.status = params.approved ? "approved" : "rejected";
    item.resolvedAt = new Date().toISOString();
    item.resolvedChannel = params.channel;
    return { accepted: true, approval: { ...item } };
  }

  async handoverList(includeResolved = false) {
    const items = includeResolved
      ? this.handovers
      : this.handovers.filter((h) => h.status === "waiting");
    return { handovers: items.map((h) => ({ ...h })) };
  }

  async handoverContinue(handoverId: string, action: "continue" | "abort" = "continue") {
    const item = this.handovers.find((h) => h.handoverId === handoverId);
    if (!item) {
      return { ok: false, handover: null };
    }
    item.status = action === "continue" ? "continued" : "aborted";
    item.resolvedAt = new Date().toISOString();
    const task = this.tasks.find((t) => t.taskId === item.taskId);
    if (task && task.status === "waiting_handover") {
      task.status = action === "continue" ? "completed" : "stopped";
    }
    return { ok: true, handover: { ...item } };
  }

  async modelsCatalog() {
    return {
      models: this.catalog.map((m) => ({ ...m })),
      customLocalGgufs: this.customGgufs.map((g) => ({ ...g })),
      modelsDir: "%APPDATA%\\Karta\\models",
    };
  }

  async modelsAcceptLicense(modelId: string) {
    const item = this.catalog.find((m) => m.id === modelId);
    if (!item) throw new Error(`Unknown model ${modelId}`);
    item.licenseAccepted = true;
    item.licenseAcceptedAt = new Date().toISOString();
    item.downloadReady = true;
    return { model: { ...item } };
  }

  async modelsStartDownload(modelId: string) {
    const item = this.catalog.find((m) => m.id === modelId);
    if (!item) throw new Error(`Unknown model ${modelId}`);
    if (item.requiresDownloadAcceptance && !item.licenseAccepted) {
      throw new Error("Accept the model licence before downloading weights");
    }
    item.installed = true;
    item.localPath = `%APPDATA%\\Karta\\models\\${item.ggufFile}`;
    item.downloadStatus = {
      modelId: item.id,
      state: "completed",
      bytesDownloaded: 1_100_000_000,
      totalBytes: 1_100_000_000,
      progressPct: 100,
      filePath: item.localPath,
      updatedAt: new Date().toISOString(),
    };
    return { ...item };
  }

  async modelsSelectLocalGguf(params: {
    filePath: string;
    role?: BrainRole;
    alias?: string;
    sizeBytes?: number;
  }) {
    const fileName = params.filePath.split(/[/\\]/).pop() || "custom-model.gguf";
    const slug =
      params.alias ||
      fileName
        .replace(/\.gguf$/i, "")
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-");
    const selection: LocalGgufSelection = {
      filePath: params.filePath,
      fileName,
      sizeBytes: params.sizeBytes ?? 1_248_000_000,
      role: params.role,
      modelSpec: `local:${slug}`,
      licenseGateBypassed: true,
      selectedAt: new Date().toISOString(),
    };
    this.customGgufs = [
      selection,
      ...this.customGgufs.filter((g) => g.filePath !== selection.filePath),
    ];
    this.brainState.local.model = fileName;
    if (params.role) {
      this.brainState.brain[params.role] = selection.modelSpec;
    }
    return {
      selection,
      updatedBrain: { ...this.brainState.brain },
    };
  }

  async brainGetConfig(): Promise<BrainConfigState> {
    return {
      ...this.brainState,
      brain: { ...this.brainState.brain },
      local: { ...this.brainState.local },
      customProviders: { ...this.brainState.customProviders },
      configuredCloudProviders: [...this.brainState.configuredCloudProviders],
    };
  }

  async brainSetRole(role: BrainRole, model: string) {
    this.brainState.brain[role] = model;
    return {
      brain: { ...this.brainState.brain },
      localOnlyMode: this.brainState.localOnlyMode,
    };
  }

  async keysList() {
    return {
      keys: this.keys.map((k) => ({ ...k })),
      localOnlyMode: this.brainState.localOnlyMode,
    };
  }

  async keysSet(provider: string, apiKey: string) {
    const trimmed = apiKey.trim();
    const masked =
      trimmed.length <= 6
        ? "••••••"
        : `${trimmed.slice(0, 3)}••••${trimmed.slice(-4)}`;
    const existing = this.keys.find((k) => k.provider === provider);
    if (existing) {
      existing.configured = true;
      existing.source = "vault";
      existing.maskedPreview = masked;
      existing.updatedAt = new Date().toISOString();
    } else {
      this.keys.push({
        provider,
        displayName: provider,
        configured: true,
        source: "vault",
        maskedPreview: masked,
        updatedAt: new Date().toISOString(),
        isCustom: true,
      });
    }
    this.recomputeLocalOnly();
    return {
      provider,
      configured: true as const,
      maskedPreview: masked,
      localOnlyMode: this.brainState.localOnlyMode,
    };
  }

  async keysDelete(provider: string) {
    const existing = this.keys.find((k) => k.provider === provider);
    let deleted = false;
    if (existing && existing.configured) {
      existing.configured = false;
      existing.source = "none";
      existing.maskedPreview = null;
      existing.updatedAt = null;
      deleted = true;
    }
    this.recomputeLocalOnly();
    return {
      provider,
      deleted,
      localOnlyMode: this.brainState.localOnlyMode,
    };
  }

  async costGuardGet(): Promise<CostGuardState> {
    return {
      costGuard: { ...this.costGuard.costGuard },
      todayTokens: this.costGuard.todayTokens,
      todayInr: this.costGuard.todayInr,
    };
  }

  async costGuardSet(params: {
    enabled?: boolean;
    daily_token_cap?: number;
    daily_inr_cap?: number;
  }) {
    if (typeof params.enabled === "boolean") {
      this.costGuard.costGuard.enabled = params.enabled;
    }
    if (typeof params.daily_token_cap === "number" && params.daily_token_cap > 0) {
      this.costGuard.costGuard.daily_token_cap = Math.round(params.daily_token_cap);
    }
    if (typeof params.daily_inr_cap === "number" && params.daily_inr_cap > 0) {
      this.costGuard.costGuard.daily_inr_cap = params.daily_inr_cap;
    }
    return { costGuard: { ...this.costGuard.costGuard } };
  }

  async telegramStatus(): Promise<TelegramStatus> {
    return {
      ...this.telegram,
      pairedDevices: this.telegram.pairedDevices.map((d) => ({ ...d })),
      activePairing: this.telegram.activePairing ? { ...this.telegram.activePairing } : null,
    };
  }

  async telegramPairStart() {
    const randomHex = Array.from({ length: 16 }, (_, idx) =>
      ((Date.now() + idx * 97) % 16).toString(16),
    ).join("");
    const token = `krt_${randomHex}9a4c`;
    const botUsername = this.telegram.botUsername ?? "karta_local_bot";
    const deepLink = `https://t.me/${botUsername}?start=pair_${token}`;
    const startCommand = `/start pair_${token}`;
    const now = new Date();
    const expires = new Date(now.getTime() + 5 * 60_000);
    const pairing: TelegramPairingTokenPayload = {
      token,
      botUsername,
      deepLink,
      startCommand,
      qrSvg: generatePreviewQrSvg(deepLink),
      qrAscii: "Preview QR",
      createdAt: now.toISOString(),
      expiresAt: expires.toISOString(),
      ttlSeconds: 300,
      privacyNotice: TELEGRAM_PRIVACY_NOTICE_TEXT,
    };
    this.telegram.activePairing = pairing;
    return {
      pairing,
      privacyNotice: TELEGRAM_PRIVACY_NOTICE_TEXT,
    };
  }

  async telegramUnpair(telegramUserId: string) {
    const before = this.telegram.pairedDevices.length;
    this.telegram.pairedDevices = this.telegram.pairedDevices.filter(
      (d) => d.telegramUserId !== telegramUserId,
    );
    return {
      telegramUserId,
      unpaired: this.telegram.pairedDevices.length < before,
    };
  }

  async telegramSetScreenshots(enabled: boolean) {
    this.telegram.screenshotRepliesEnabled = enabled;
    this.telegram.pairedDevices = this.telegram.pairedDevices.map((d) => ({
      ...d,
      screenshotRepliesEnabled: enabled,
    }));
    return { screenshotRepliesEnabled: enabled };
  }

  async upgradeTipStatus(): Promise<UpgradeTipStatus> {
    return { ...this.upgradeTip };
  }

  async upgradeTipDismiss(): Promise<UpgradeTipStatus> {
    this.upgradeTip.dismissed = true;
    this.upgradeTip.visible = false;
    this.upgradeTip.dismissedAt = new Date().toISOString();
    return { ...this.upgradeTip };
  }

  async triggerKillSwitch(
    source = "tauri",
    reason = "User clicked Emergency Stop (रुको)",
  ): Promise<KillSwitchReport> {
    this.killSwitchTriggered = true;
    for (const task of this.tasks) {
      if (
        task.status !== "running" &&
        task.status !== "waiting_approval" &&
        task.status !== "waiting_handover"
      ) {
        continue;
      }
      task.status = "stopped";
    }
    return {
      stageReached: "stage1_graceful",
      stopEventSignaled: true,
      rpcTriggered: true,
      gracefulExit: true,
      hardKilled: false,
      corePid: 18420,
      elapsedMs: 142,
      source,
      reason,
      error: null,
    };
  }

  async pickLocalGguf(): Promise<PickedGgufFile | null> {
    return {
      filePath: "C:\\Models\\my-custom-hinglish-q4.gguf",
      fileName: "my-custom-hinglish-q4.gguf",
      sizeBytes: 1_420_000_000,
      licenseGateBypassed: true,
    };
  }

  async minimizeToTray(): Promise<void> {
    // Preview mode no-op; Tauri runtime destroys WebView2 window to reclaim Lite-tier RAM.
  }

  async openExternalUrl(url: string): Promise<void> {
    if (typeof window !== "undefined" && url.startsWith("https://")) {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }
}

export function createKartaClient(): KartaClient {
  return isTauriRuntime() ? new TauriKartaClient() : new PreviewCoreAdapter();
}
