import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  Bot,
  InlineKeyboard,
  InputFile,
  type BotConfig,
  type Context,
  type PollingOptions,
  type Transformer,
} from "grammy";
import type { BotFullInfo, Update } from "grammy/types";
import {
  ApprovalResponseSchema,
  CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  T3_VOICE_REFUSAL_MESSAGE_HINGLISH,
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  TelegramStatusSchema,
  type ApprovalHandler,
  type ApprovalRequest,
  type ApprovalResponse,
  type DesktopApprovalTier,
  type HandoverDetection,
  type HandoverHandler,
  type HandoverReason,
  type NumberedMarkCandidate,
  type RedactionBox,
  type TelegramPairingTokenPayload,
  type TelegramStatus,
  type VaultResolver,
} from "@anvikta-labs/karta-shared";
import {
  buildNumberedMarkPrompt,
  parseNumberedMarkReply,
  UnredactedScreenshotError,
  type BuildNumberedMarkPromptResult,
} from "./numbered-marks.js";
import {
  PAIRING_EXPIRED_OR_INVALID_HINGLISH,
  TELEGRAM_BOT_TOKEN_VAULT_KEY,
  TelegramPairingManager,
  UNPAIRED_USER_REJECTION_HINGLISH,
  hasTelegramBotToken,
  readTelegramBotToken,
  type PairedTelegramUser,
  type TelegramPairingChallenge,
} from "./pairing.js";
import {
  GatewaySessionManager,
  TELEGRAM_PRIVACY_NOTICE,
} from "./session-manager.js";

// ============================================================================
// Constants & Exact Architecture Copy (§1.1, §5.1, §5.4, §5.5)
// ============================================================================

export const TELEGRAM_HANDOVER_MESSAGES: Readonly<Record<HandoverReason, string>> =
  Object.freeze({
    captcha: CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
    otp: "Is page par OTP maanga gaya hai — PC par aap khud OTP enter karein, phir 'continue' bhejein.",
    payment:
      "Yeh payment page hai — payment aap khud verify aur complete karein, phir 'continue' bhejein.",
    login:
      "Is page par login zaroori hai — PC par aap khud sign in karein, phir 'continue' bhejein.",
  });

export const TELEGRAM_KILL_SWITCH_CONFIRMED_HINGLISH =
  "Emergency stop trigger ho gaya hai — sabhi active tasks aur processes turant roke ja rahe hain." as const;

export const TELEGRAM_T3_TEXT_REFUSAL_HINGLISH =
  `${T3_VOICE_REFUSAL_MESSAGE_HINGLISH} Text ya voice message se T3 approve nahi ho sakta — upar diye gaye 'Approve ✅' button par tap karein.` as const;

export const TELEGRAM_SCREENSHOTS_ON_HINGLISH =
  "Screenshot replies ON kar diye gaye hain. Bhejne se pehle sabhi vault values black-out/redact ki jayengi." as const;

export const TELEGRAM_SCREENSHOTS_OFF_HINGLISH =
  "Screenshot replies OFF kar diye gaye hain. Ab screenshots nahi bheje jayenge; sirf text aur numbered lists bheji jayengi." as const;

// ============================================================================
// Types
// ============================================================================

export type TelegramTaskCategory =
  | "desktop"
  | "browser"
  | "mcp"
  | "file"
  | "shell";

export interface TelegramCommandInput {
  text: string;
  inputKind: "text" | "voice";
  category: TelegramTaskCategory;
  telegramUserId: string;
  chatId: string;
  sessionId: string;
  user: PairedTelegramUser;
}

export interface TelegramCommandResult {
  replyHinglish?: string;
}

export interface TelegramVoiceNoteInput {
  audioBuffer: Buffer;
  fileId: string;
  mimeType?: string;
  durationSeconds?: number;
  telegramUserId: string;
  chatId: string;
}

export interface TelegramVoiceNoteTranscript {
  transcript: string;
  language?: string;
}

export interface TelegramKillSwitchEvent {
  source: "telegram";
  reason: string;
  telegramUserId: string;
  chatId: string;
  timestamp: string;
}

export interface TelegramApprovalCardRequest {
  approvalId?: string;
  taskId: string;
  tier: DesktopApprovalTier;
  summaryHinglish: string;
  actionSummary?: string;
  domainOrApp?: string;
  url?: string;
  targetDescription?: string;
  /** Optional explicit recipient Telegram user ID; defaults to first paired user. */
  telegramUserId?: string;
  /** Optional override nonce; generated cryptographically if omitted. */
  nonce?: string;
  /** Optional timeout in ms when awaiting resolution via `requestApproval()`. */
  timeoutMs?: number;
}

export interface TelegramApprovalDecision {
  approvalId: string;
  taskId: string;
  tier: DesktopApprovalTier;
  approved: boolean;
  channel: "telegram";
  freshConfirmation: boolean;
  nonceVerified: boolean;
  telegramUserId: string;
  chatId: string;
  reason?: string;
  respondedAt: string;
}

export interface TelegramHandoverCardRequest {
  handoverId?: string;
  taskId: string;
  reason: HandoverReason;
  messageHinglish?: string;
  url?: string;
  windowTitle?: string;
  telegramUserId?: string;
  timeoutMs?: number;
}

export interface TelegramHandoverResolution {
  handoverId: string;
  taskId: string;
  reason: HandoverReason;
  action: "continue" | "abort";
  resolvedVia: "text" | "voice" | "button" | "kill_switch" | "timeout";
  telegramUserId?: string;
  respondedAt: string;
}

export interface TelegramNumberedMarkRequest {
  promptId?: string;
  candidates: readonly NumberedMarkCandidate[];
  pngBuffer?: Uint8Array;
  pngBase64?: string;
  /** Fail-closed redaction gate (§5.2): must be `true` when sending screenshots. */
  redacted?: boolean;
  redactionBoxes?: readonly RedactionBox[];
  applyRedactionBoxes?: boolean;
  promptHinglish?: string;
  telegramUserId?: string;
  timeoutMs?: number;
}

export interface TelegramNumberedMarkSelection {
  promptId: string;
  candidate: NumberedMarkCandidate;
  rawReply: string;
  matchType: "index" | "word_index" | "ref" | "label_exact" | "label_fuzzy";
  telegramUserId: string;
  respondedAt: string;
}

export interface TelegramRemoteAdapterOptions {
  /** Vault resolver used to read `telegram_bot_token` (vault-only, never stored on disk). */
  vault?: VaultResolver;
  /** Vault key name for the bot token (default: `"telegram_bot_token"`). */
  vaultKey?: string;
  /** Optional direct bot token (useful in isolated tests; never persisted to disk). */
  botToken?: string;
  /** Pre-supplied bot identity for 100% offline testing (avoids `getMe` network call). */
  botInfo?: BotFullInfo;
  /** Optional fallback bot username used for pairing links before `init()` runs. */
  botUsername?: string;
  /** Custom grammY `api.config.use(...)` transformer (enables 100% offline test seam). */
  apiTransformer?: Transformer;
  /** Optional grammY `BotConfig.client` options. */
  clientConfig?: BotConfig<Context>["client"];
  /** Shared `GatewaySessionManager` (created automatically if omitted). */
  sessionManager?: GatewaySessionManager;
  /** Shared `TelegramPairingManager` (created automatically if omitted). */
  pairingManager?: TelegramPairingManager;
  /** Text redactor applied to EVERY outbound message, caption, and callback answer. */
  redactText?: (text: string) => string;
  /** Checks whether the Windows interactive desktop is currently locked (§1.1). */
  isDesktopLocked?: () => Promise<boolean> | boolean;
  /** Optional custom task category classifier (defaults to `classifyTelegramTaskCategory`). */
  classifyTask?: (text: string) => Promise<TelegramTaskCategory> | TelegramTaskCategory;
  /** Invoked when a paired user sends an allowed text or transcribed voice command. */
  onCommand?: (
    input: TelegramCommandInput,
  ) => Promise<TelegramCommandResult | string | void> | TelegramCommandResult | string | void;
  /** Invoked when a paired user sends a voice note (receives downloaded audio bytes). */
  onVoiceNote?: (
    input: TelegramVoiceNoteInput,
  ) => Promise<TelegramVoiceNoteTranscript | string> | TelegramVoiceNoteTranscript | string;
  /** Injectable voice file downloader (offline seam; production downloads via Bot API `getFile`). */
  fetchVoiceBuffer?: (
    fileId: string,
    meta: { mimeType?: string; durationSeconds?: number },
  ) => Promise<Uint8Array>;
  /** Invoked immediately on `/stop` or kill-switch voice/text phrases (§1.3, §5.5). */
  onKillSwitch?: (event: TelegramKillSwitchEvent) => Promise<void> | void;
  /** Invoked whenever an approval card is approved or rejected. */
  onApprovalDecision?: (decision: TelegramApprovalDecision) => Promise<void> | void;
  /** Invoked whenever a handover pause is continued or aborted. */
  onHandoverResolved?: (resolution: TelegramHandoverResolution) => Promise<void> | void;
  /** Invoked whenever a numbered-mark prompt is answered by the user. */
  onNumberedMarkSelected?: (
    selection: TelegramNumberedMarkSelection,
  ) => Promise<void> | void;
  /** Invoked whenever Telegram connection/pairing/screenshot status changes. */
  onStatusChange?: (status: TelegramStatus) => void;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

// ============================================================================
// Internal Pending State Records
// ============================================================================

interface PendingApprovalRecord {
  slotId: string;
  approvalId: string;
  taskId: string;
  tier: DesktopApprovalTier;
  nonce: string;
  nonceBytes: Buffer;
  telegramUserId: string;
  chatId: string;
  summaryHinglish: string;
  domainOrApp?: string;
  resolved: boolean;
  resolveWaiter?: (decision: TelegramApprovalDecision) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingHandoverRecord {
  slotId: string;
  handoverId: string;
  taskId: string;
  reason: HandoverReason;
  nonce: string;
  nonceBytes: Buffer;
  telegramUserId: string;
  chatId: string;
  resolved: boolean;
  resolveWaiter?: (resolution: TelegramHandoverResolution) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingNumberedMarkRecord {
  promptId: string;
  telegramUserId: string;
  chatId: string;
  candidates: NumberedMarkCandidate[];
  resolved: boolean;
  resolveWaiter?: (selection: TelegramNumberedMarkSelection | null) => void;
  timer?: ReturnType<typeof setTimeout>;
}

// ============================================================================
// Deterministic Helpers (Task Classification, Kill-Switch, Approval/Continue Phrases)
// ============================================================================

const KILL_SWITCH_TEXT_RE =
  /^(?:\/stop(?:@[a-z0-9_]+)?|stop|ruko|ruk\s+jao|band\s+karo|cancel\s+all|emergency\s+stop|रुको|रुक\s+जाओ|बंद\s+करो)[!.?]*$/i;

const CONTINUE_HANDOVER_RE =
  /^(?:continue|resume|aage\s+badho|aage\s+chalo|ho\s+gaya|kar\s+diya|done|bhara|bhar\s+diya|proceed|next)[!.?]*$/i;

const ABORT_HANDOVER_RE =
  /^(?:abort|cancel|chhodo|rehne\s+do|mat\s+karo|band\s+karo)[!.?]*$/i;

const APPROVAL_AFFIRMATIVE_RE =
  /^(?:haan|ha|han|yes|y|approve|approved|confirm|confirmed|ok|okay|theek\s+hai|thik\s+hai|karo|kar\s+do|proceed|book\s+karo|हाँ|हां|ठीक\s+है)(?:\s+(?:approve|confirm|karo|kar\s+do|please|plz|bhai|bro|karta|payment|booking|transfer|submit|action|it|this|haan|yes))*[!.?]*$/i;

const APPROVAL_INTENT_WORD_RE =
  /\b(haan|han|yes|approve|approved|confirm|confirmed|okay|theek\s+hai|thik\s+hai|proceed|book\s+karo|kar\s+do)\b|हाँ|हां|ठीक\s+है/i;

const APPROVAL_NEGATIVE_RE =
  /^(?:nahi|nahin|na|no|n|reject|rejected|deny|denied|cancel|mat\s+karo|rehne\s+do|नहीं|ना)[!.?]*$/i;

const DESKTOP_TASK_RE =
  /\b(notepad|calculator|calc\.exe|explorer|file\s+explorer|ms\s*word|winword|excel|powerpoint|paint|mspaint|task\s+manager|settings\s+app|desktop\s+app|desktop\s+action|focus_window|sendinput|uia|click\s+on\s+desktop|window\s+kholo|app\s+kholo|notepad\s+kholo|word\s+kholo|excel\s+kholo|paint\s+kholo|screenshot\s+lo|screen\s+capture)\b/i;

const SHELL_TASK_RE =
  /\b(run\s+command|shell|powershell|cmd\.exe|terminal|command\s+prompt|echo\s+|dir\s+|ls\s+|git\s+|node\s+|pnpm\s+)\b/i;

const MCP_TASK_RE =
  /\b(mcp|call_mcp|api\s*setu|e-?invoice\s+sandbox|mcp\s+tool|mcp\s+server)\b/i;

const FILE_TASK_RE =
  /\b(read_file|write_file|rename\s+file|find\s+file|move\s+file|delete\s+file|list\s+files|downloads\s+folder|documents\s+folder|\.txt\b|\.pdf\b|\.csv\b|\.docx\b|\.xlsx\b|file\s+dhoondho|file\s+padho)\b/i;

const BROWSER_TASK_RE =
  /\b(https?:\/\/|www\.|browser|edge|chrome|playwright|website|web\s+page|irctc|train|gstin|gst\s+portal|digilocker|parivahan|umang|google|search|portal|tab|url)\b/i;

/**
 * Classifies a Hinglish/English command into a Karta execution category so locked-PC
 * enforcement (§1.1) can refuse desktop actions while still allowing browser/MCP/file/shell tasks.
 */
export function classifyTelegramTaskCategory(text: string): TelegramTaskCategory {
  const clean = text.trim();
  if (DESKTOP_TASK_RE.test(clean)) return "desktop";
  if (MCP_TASK_RE.test(clean)) return "mcp";
  if (SHELL_TASK_RE.test(clean)) return "shell";
  if (FILE_TASK_RE.test(clean)) return "file";
  if (BROWSER_TASK_RE.test(clean)) return "browser";
  return "browser";
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// ============================================================================
// TelegramRemoteAdapter (grammY)
// ============================================================================

/**
 * grammY-based Telegram remote control adapter for Karta (§1.1, §2.3, §5.1–5.5).
 *
 * Designed with injectable `botInfo`, `apiTransformer`, and `fetchVoiceBuffer`
 * seams so tests run 100% offline with zero network calls while production runs
 * real grammY long polling (`start()`).
 */
export class TelegramRemoteAdapter {
  readonly sessionManager: GatewaySessionManager;
  readonly pairingManager: TelegramPairingManager;

  private readonly vault?: VaultResolver;
  private readonly vaultKey: string;
  private readonly directBotToken?: string;
  private readonly initialBotInfo?: BotFullInfo;
  private readonly apiTransformer?: Transformer;
  private readonly clientConfig?: BotConfig<Context>["client"];
  private readonly redactTextFn?: (text: string) => string;
  private readonly isDesktopLockedFn?: () => Promise<boolean> | boolean;
  private readonly classifyTaskFn: (
    text: string,
  ) => Promise<TelegramTaskCategory> | TelegramTaskCategory;
  private readonly onCommand?: TelegramRemoteAdapterOptions["onCommand"];
  private readonly onVoiceNote?: TelegramRemoteAdapterOptions["onVoiceNote"];
  private readonly fetchVoiceBufferFn?: TelegramRemoteAdapterOptions["fetchVoiceBuffer"];
  private readonly onKillSwitch?: TelegramRemoteAdapterOptions["onKillSwitch"];
  private readonly onApprovalDecision?: TelegramRemoteAdapterOptions["onApprovalDecision"];
  private readonly onHandoverResolved?: TelegramRemoteAdapterOptions["onHandoverResolved"];
  private readonly onNumberedMarkSelected?: TelegramRemoteAdapterOptions["onNumberedMarkSelected"];
  private readonly onStatusChange?: TelegramRemoteAdapterOptions["onStatusChange"];
  private readonly now: () => number;

  private bot: Bot | null = null;
  private activeBotToken: string | null = null;
  private resolvedBotUsername: string | null;
  private initialized = false;
  private running = false;

  private readonly pendingApprovals = new Map<string, PendingApprovalRecord>();
  private readonly pendingHandovers = new Map<string, PendingHandoverRecord>();
  private readonly pendingNumberedMarks = new Map<string, PendingNumberedMarkRecord>();

  constructor(options: TelegramRemoteAdapterOptions = {}) {
    this.vault = options.vault;
    this.vaultKey = options.vaultKey ?? TELEGRAM_BOT_TOKEN_VAULT_KEY;
    this.directBotToken = options.botToken?.trim() || undefined;
    this.initialBotInfo = options.botInfo;
    this.resolvedBotUsername =
      options.botInfo?.username ??
      options.botUsername?.trim().replace(/^@+/, "") ??
      null;
    this.apiTransformer = options.apiTransformer;
    this.clientConfig = options.clientConfig;
    this.redactTextFn = options.redactText;
    this.isDesktopLockedFn = options.isDesktopLocked;
    this.classifyTaskFn = options.classifyTask ?? classifyTelegramTaskCategory;
    this.onCommand = options.onCommand;
    this.onVoiceNote = options.onVoiceNote;
    this.fetchVoiceBufferFn = options.fetchVoiceBuffer;
    this.onKillSwitch = options.onKillSwitch;
    this.onApprovalDecision = options.onApprovalDecision;
    this.onHandoverResolved = options.onHandoverResolved;
    this.onNumberedMarkSelected = options.onNumberedMarkSelected;
    this.onStatusChange = options.onStatusChange;
    this.now = options.now ?? (() => Date.now());

    this.pairingManager =
      options.pairingManager ?? new TelegramPairingManager({ now: this.now });
    this.sessionManager =
      options.sessionManager ??
      new GatewaySessionManager({
        redactText: (text) => this.redactOutboundText(text),
      });

    // Hydrate existing persisted paired users into GatewaySessionManager immediately.
    this.syncPairedUsersToSessions();
  }

  // --------------------------------------------------------------------------
  // Lifecycle: init / start / stop / handleUpdate
  // --------------------------------------------------------------------------

  /**
   * Resolves the bot token strictly from Vault (or test injection), builds the
   * grammY `Bot`, installs outbound redaction + test transformers, wires handlers,
   * and initializes grammY (`bot.init()` when `botInfo` wasn't pre-supplied).
   */
  async init(): Promise<void> {
    if (this.initialized && this.bot) return;

    const token = await this.resolveBotToken();
    if (!token) {
      throw new Error(
        `Telegram bot token not found in vault key "${this.vaultKey}". Store it in the Vault first (never plaintext on disk).`,
      );
    }

    this.activeBotToken = token;
    const bot = new Bot(token, {
      ...(this.initialBotInfo ? { botInfo: this.initialBotInfo } : {}),
      ...(this.clientConfig ? { client: this.clientConfig } : {}),
    });

    // Optional injected offline transport / capture transformer (innermost before HTTP)
    if (this.apiTransformer) {
      bot.api.config.use(this.apiTransformer);
    }

    // Defense-in-depth #1: global outbound text/caption redaction transformer installed
    // OUTERMOST so EVERY Bot API call (including offline test transformers) receives
    // redacted text/captions and never leaks vault secrets or bot tokens!
    bot.api.config.use(this.createRedactionTransformer());

    this.registerHandlers(bot);

    if (!this.initialBotInfo) {
      await bot.init();
    }

    this.bot = bot;
    this.resolvedBotUsername =
      bot.botInfo?.username ?? this.resolvedBotUsername;
    this.initialized = true;
    this.syncPairedUsersToSessions();
    this.emitStatusChange();
  }

  /**
   * Starts real grammY long polling in production.
   */
  async start(pollingOptions?: PollingOptions): Promise<void> {
    await this.init();
    const bot = this.requireBot();
    if (this.running) return;
    this.running = true;
    this.emitStatusChange();

    await bot.start({
      drop_pending_updates: true,
      ...pollingOptions,
      onStart: async (info) => {
        this.resolvedBotUsername = info.username ?? this.resolvedBotUsername;
        this.emitStatusChange();
        await pollingOptions?.onStart?.(info);
      },
    });
  }

  /**
   * Stops long polling cleanly and cancels any pending timers.
   */
  async stop(): Promise<void> {
    this.running = false;
    if (this.bot?.isRunning()) {
      await this.bot.stop();
    }
    this.clearAllPendingTimers();
    this.emitStatusChange();
  }

  /**
   * Processes a single Telegram `Update` directly through the grammY middleware pipeline.
   * Enables 100% offline deterministic testing with zero network calls!
   */
  async handleUpdate(update: Update): Promise<void> {
    if (!this.initialized || !this.bot) {
      await this.init();
    }
    await this.requireBot().handleUpdate(update);
  }

  /**
   * Exposes the underlying grammY `Bot` instance (after `init()`).
   */
  getBot(): Bot | null {
    return this.bot;
  }

  // --------------------------------------------------------------------------
  // Pairing, Status & Settings Management (RPC-Aligned)
  // --------------------------------------------------------------------------

  /**
   * Starts a cryptographic single-use QR pairing challenge (`telegram.pair_start`).
   */
  startPairing(options?: {
    botUsername?: string;
    ttlSeconds?: number;
    ttlMs?: number;
  }): {
    challenge: TelegramPairingChallenge;
    pairing: TelegramPairingTokenPayload;
    privacyNotice: string;
  } {
    const botUsername =
      options?.botUsername?.trim().replace(/^@+/, "") ||
      this.resolvedBotUsername ||
      "karta_local_bot";
    const challenge = this.pairingManager.createPairingChallenge({
      botUsername,
      ttlMs: options?.ttlMs,
      ttlSeconds: options?.ttlSeconds,
    });
    const pairing = this.pairingManager.toPairingTokenPayload(challenge);
    this.emitStatusChange();
    return {
      challenge,
      pairing,
      privacyNotice: TELEGRAM_PRIVACY_NOTICE_TEXT,
    };
  }

  /**
   * Unpairs a Telegram user across both `pairingManager` and `sessionManager` (`telegram.unpair`).
   */
  unpairUser(telegramUserId: string | number): boolean {
    const id = String(telegramUserId).trim();
    const removed = this.pairingManager.unpairUser(id);
    this.sessionManager.unpairSession(`telegram:${id}`);
    if (removed) {
      this.emitStatusChange();
    }
    return removed;
  }

  /**
   * Updates `screenshotRepliesEnabled` for one paired user or all paired users (`telegram.set_screenshots`).
   */
  setScreenshotRepliesEnabled(
    enabled: boolean,
    telegramUserId?: string | number,
  ): { screenshotRepliesEnabled: boolean; telegramUserId?: string } {
    if (telegramUserId !== undefined) {
      const id = String(telegramUserId).trim();
      const updated = this.pairingManager.setScreenshotRepliesEnabled(id, enabled);
      if (updated) {
        this.sessionManager.pairSession({
          sessionId: `telegram:${id}`,
          userId: id,
          channel: "telegram",
          screenshotRepliesEnabled: enabled,
        });
      }
      this.emitStatusChange();
      return { screenshotRepliesEnabled: Boolean(enabled), telegramUserId: id };
    }

    this.pairingManager.setAllScreenshotRepliesEnabled(enabled);
    for (const user of this.pairingManager.listPairedUsers()) {
      this.sessionManager.pairSession({
        sessionId: `telegram:${user.telegramUserId}`,
        userId: user.telegramUserId,
        channel: "telegram",
        screenshotRepliesEnabled: enabled,
      });
    }
    this.emitStatusChange();
    return { screenshotRepliesEnabled: Boolean(enabled) };
  }

  /**
   * Returns current status matching `TelegramStatusSchema` (`telegram.status`).
   * NEVER exposes the raw bot token!
   */
  async getStatusAsync(): Promise<TelegramStatus> {
    const configured =
      Boolean(this.directBotToken) ||
      Boolean(this.activeBotToken) ||
      (this.vault ? await hasTelegramBotToken(this.vault, this.vaultKey) : false);
    return this.buildStatusSnapshot(configured);
  }

  /**
   * Synchronous status snapshot matching `TelegramStatusSchema`.
   */
  getStatus(): TelegramStatus {
    const configured = Boolean(this.directBotToken || this.activeBotToken);
    return this.buildStatusSnapshot(configured);
  }

  // --------------------------------------------------------------------------
  // Outbound Safe Messaging & Redacted Screenshots (§5.2, §5.5)
  // --------------------------------------------------------------------------

  /**
   * Sends a redacted text message to a paired Telegram user and records it in `GatewaySessionManager`.
   */
  async sendTextToPairedUser(
    text: string,
    telegramUserId?: string | number,
  ): Promise<void> {
    const user = this.resolveRecipientUser(telegramUserId);
    const safeText = this.redactOutboundText(text);
    const bot = this.requireBot();
    await bot.api.sendMessage(user.chatId, safeText);
    await this.recordSessionOutbound(user, safeText);
  }

  /**
   * Sends a vault-redacted screenshot to a paired user, respecting `screenshotRepliesEnabled`
   * and enforcing the fail-closed `redacted === true` gate (§5.2, §5.5).
   */
  async sendRedactedScreenshot(options: {
    pngBuffer: Uint8Array;
    redacted: boolean;
    caption: string;
    telegramUserId?: string | number;
    filename?: string;
  }): Promise<{ sentAs: "photo" | "text_only" }> {
    if (!options.redacted) {
      throw new UnredactedScreenshotError();
    }
    const user = this.resolveRecipientUser(options.telegramUserId);
    const safeCaption = this.redactOutboundText(options.caption);
    const bot = this.requireBot();

    if (!user.screenshotRepliesEnabled) {
      await bot.api.sendMessage(user.chatId, safeCaption);
      await this.recordSessionOutbound(user, safeCaption, {
        screenshotSuppressed: true,
      });
      return { sentAs: "text_only" };
    }

    const file = new InputFile(
      Buffer.from(options.pngBuffer),
      options.filename ?? "karta-redacted.png",
    );
    await bot.api.sendPhoto(user.chatId, file, { caption: safeCaption });
    await this.recordSessionOutbound(user, safeCaption, {
      hasRedactedPhoto: true,
    });
    return { sentAs: "photo" };
  }

  // --------------------------------------------------------------------------
  // T2 & T3 Approval Cards (§5.4)
  // --------------------------------------------------------------------------

  /**
   * Posts a T2 or T3 approval card with inline `Approve ✅` / `Reject ❌` buttons
   * secured by a one-time cryptographic nonce, and returns card metadata immediately.
   */
  async postApprovalCard(
    request: TelegramApprovalCardRequest,
  ): Promise<{
    approvalId: string;
    nonce: string;
    tier: DesktopApprovalTier;
    telegramUserId: string;
    chatId: string;
  }> {
    const user = this.resolveRecipientUser(request.telegramUserId);
    const bot = this.requireBot();

    const approvalId = request.approvalId?.trim() || `appr_${randomUUID()}`;
    const slotId = randomBytes(6).toString("hex"); // 12 chars
    const nonce = request.nonce?.trim() || randomBytes(6).toString("hex"); // 12 chars
    const nonceBytes = Buffer.from(nonce, "utf8");

    const record: PendingApprovalRecord = {
      slotId,
      approvalId,
      taskId: request.taskId,
      tier: request.tier,
      nonce,
      nonceBytes,
      telegramUserId: user.telegramUserId,
      chatId: user.chatId,
      summaryHinglish: request.summaryHinglish,
      domainOrApp: request.domainOrApp,
      resolved: false,
    };
    this.pendingApprovals.set(slotId, record);

    const cardText = this.redactOutboundText(this.formatApprovalCardText(request));
    // Callback payload format: `ap:y:<12hex>:<12hex>` (~30 bytes, well below Telegram's 64-byte limit)
    const keyboard = new InlineKeyboard()
      .text("Approve ✅", `ap:y:${slotId}:${nonce}`)
      .text("Reject ❌", `ap:n:${slotId}:${nonce}`);

    await bot.api.sendMessage(user.chatId, cardText, {
      reply_markup: keyboard,
    });
    await this.recordSessionOutbound(user, cardText, {
      approvalId,
      tier: request.tier,
    });

    return {
      approvalId,
      nonce,
      tier: request.tier,
      telegramUserId: user.telegramUserId,
      chatId: user.chatId,
    };
  }

  /**
   * Sends a T2/T3 approval card and awaits the paired user's explicit response.
   * For T3, ONLY an inline button callback with verified paired `userId` and one-time
   * nonce can approve — text and voice approvals are strictly rejected (§5.4).
   */
  async requestApproval(
    request: TelegramApprovalCardRequest,
  ): Promise<TelegramApprovalDecision> {
    const posted = await this.postApprovalCard(request);
    const record = this.findPendingApprovalById(posted.approvalId);
    if (!record) {
      throw new Error(`Pending approval "${posted.approvalId}" vanished unexpectedly.`);
    }

    return new Promise<TelegramApprovalDecision>((resolve) => {
      record.resolveWaiter = resolve;
      if (request.timeoutMs && request.timeoutMs > 0) {
        record.timer = setTimeout(() => {
          if (record.resolved) return;
          record.resolved = true;
          this.pendingApprovals.delete(record.slotId);
          resolve({
            approvalId: record.approvalId,
            taskId: record.taskId,
            tier: record.tier,
            approved: false,
            channel: "telegram",
            freshConfirmation: false,
            nonceVerified: false,
            telegramUserId: record.telegramUserId,
            chatId: record.chatId,
            reason: "Approval request timed out (fail-closed).",
            respondedAt: new Date(this.now()).toISOString(),
          });
        }, request.timeoutMs);
      }
    });
  }

  /**
   * Adapts this Telegram adapter into a standard `ApprovalHandler` compatible with
   * `packages/core/src/executor.ts`.
   */
  createApprovalHandler(targetTelegramUserId?: string): ApprovalHandler {
    return async (request: ApprovalRequest): Promise<ApprovalResponse> => {
      const effectiveTier: DesktopApprovalTier =
        request.tier === "T3" || request.widenEnvelopeTo?.maxTier === "T3"
          ? "T3"
          : "T2";
      const decision = await this.requestApproval({
        taskId: request.taskId,
        tier: effectiveTier,
        summaryHinglish: request.summaryHinglish,
        actionSummary: request.action.type,
        domainOrApp: request.url ?? request.targetDescription,
        url: request.url,
        targetDescription: request.targetDescription,
        telegramUserId: targetTelegramUserId,
      });

      return ApprovalResponseSchema.parse({
        approved: decision.approved,
        channel: "telegram",
        reason: decision.reason ?? (decision.approved ? "Approved via Telegram button." : "Rejected via Telegram."),
        respondedAt: decision.respondedAt,
        ...(decision.approved && request.widenEnvelopeTo
          ? { widenEnvelope: request.widenEnvelopeTo }
          : {}),
      });
    };
  }

  // --------------------------------------------------------------------------
  // CAPTCHA / OTP / Login / Payment Handover (§5.1)
  // --------------------------------------------------------------------------

  /**
   * Sends a Hinglish handover message (matching exact §5.1 CAPTCHA copy) with
   * inline `Continue ▶️` and `Abort ❌` buttons, returning handover metadata immediately.
   */
  async sendHandoverNotice(
    request: TelegramHandoverCardRequest,
  ): Promise<{
    handoverId: string;
    nonce: string;
    telegramUserId: string;
    chatId: string;
    messageHinglish: string;
  }> {
    const user = this.resolveRecipientUser(request.telegramUserId);
    const bot = this.requireBot();

    const handoverId = request.handoverId?.trim() || `ho_${randomUUID()}`;
    const slotId = randomBytes(6).toString("hex");
    const nonce = randomBytes(6).toString("hex");
    const nonceBytes = Buffer.from(nonce, "utf8");

    const baseMessage =
      request.messageHinglish?.trim() || TELEGRAM_HANDOVER_MESSAGES[request.reason];
    const parts = [baseMessage];
    if (request.windowTitle) {
      parts.push(`Window: ${request.windowTitle}`);
    }
    if (request.url) {
      parts.push(`Page: ${request.url}`);
    }
    const safeText = this.redactOutboundText(parts.join("\n"));

    const record: PendingHandoverRecord = {
      slotId,
      handoverId,
      taskId: request.taskId,
      reason: request.reason,
      nonce,
      nonceBytes,
      telegramUserId: user.telegramUserId,
      chatId: user.chatId,
      resolved: false,
    };
    this.pendingHandovers.set(slotId, record);

    const keyboard = new InlineKeyboard()
      .text("Continue ▶️", `ho:c:${slotId}:${nonce}`)
      .text("Abort ❌", `ho:a:${slotId}:${nonce}`);

    await bot.api.sendMessage(user.chatId, safeText, {
      reply_markup: keyboard,
    });
    await this.recordSessionOutbound(user, safeText, {
      handoverId,
      handoverReason: request.reason,
    });

    return {
      handoverId,
      nonce,
      telegramUserId: user.telegramUserId,
      chatId: user.chatId,
      messageHinglish: safeText,
    };
  }

  /**
   * Sends a handover notice and waits until the paired user replies `"continue"`
   * or clicks the inline Continue/Abort button.
   */
  async requestHandover(
    request: TelegramHandoverCardRequest,
  ): Promise<TelegramHandoverResolution> {
    const sent = await this.sendHandoverNotice(request);
    const record = this.findPendingHandoverById(sent.handoverId);
    if (!record) {
      throw new Error(`Pending handover "${sent.handoverId}" vanished unexpectedly.`);
    }

    return new Promise<TelegramHandoverResolution>((resolve) => {
      record.resolveWaiter = resolve;
      if (request.timeoutMs && request.timeoutMs > 0) {
        record.timer = setTimeout(() => {
          if (record.resolved) return;
          record.resolved = true;
          this.pendingHandovers.delete(record.slotId);
          resolve({
            handoverId: record.handoverId,
            taskId: record.taskId,
            reason: record.reason,
            action: "abort",
            resolvedVia: "timeout",
            telegramUserId: record.telegramUserId,
            respondedAt: new Date(this.now()).toISOString(),
          });
        }, request.timeoutMs);
      }
    });
  }

  /**
   * Adapts this Telegram adapter into a standard `HandoverHandler` compatible with
   * `packages/core/src/executor.ts`.
   */
  createHandoverHandler(targetTelegramUserId?: string): HandoverHandler {
    return async (
      detection: HandoverDetection,
      observation,
    ): Promise<"continue" | "abort"> => {
      const resolution = await this.requestHandover({
        taskId: `handover_${randomUUID()}`,
        reason: detection.reason,
        messageHinglish:
          TELEGRAM_HANDOVER_MESSAGES[detection.reason] || detection.message,
        url: observation?.url,
        telegramUserId: targetTelegramUserId,
      });
      return resolution.action;
    };
  }

  // --------------------------------------------------------------------------
  // Numbered-Mark Screenshot Prompts (Lite Tier, §2.3 & §5.2)
  // --------------------------------------------------------------------------

  /**
   * Sends a numbered-mark screenshot (when `screenshotRepliesEnabled === true` and
   * PNG is vault-redacted) OR falls back to a text-only numbered list (when
   * `screenshotRepliesEnabled === false`). Registers a pending reply waiter.
   */
  async sendNumberedMarkPrompt(
    request: TelegramNumberedMarkRequest,
  ): Promise<{
    promptId: string;
    result: BuildNumberedMarkPromptResult;
    telegramUserId: string;
    chatId: string;
  }> {
    const user = this.resolveRecipientUser(request.telegramUserId);
    const bot = this.requireBot();

    const result = buildNumberedMarkPrompt({
      pngBuffer: request.pngBuffer,
      pngBase64: request.pngBase64,
      redacted: request.redacted,
      redactionBoxes: request.redactionBoxes,
      applyRedactionBoxes: request.applyRedactionBoxes,
      candidates: request.candidates,
      screenshotRepliesEnabled: user.screenshotRepliesEnabled,
      promptHinglish: request.promptHinglish,
      redactText: (t) => this.redactOutboundText(t),
    });

    const promptId = request.promptId?.trim() || `mark_${randomUUID()}`;
    const record: PendingNumberedMarkRecord = {
      promptId,
      telegramUserId: user.telegramUserId,
      chatId: user.chatId,
      candidates: [...result.payload.candidates],
      resolved: false,
    };
    this.pendingNumberedMarks.set(user.telegramUserId, record);

    if (result.mode === "screenshot" && result.pngBuffer) {
      const file = new InputFile(result.pngBuffer, "karta-numbered-marks.png");
      await bot.api.sendPhoto(user.chatId, file, { caption: result.caption });
      await this.recordSessionOutbound(user, result.caption, {
        promptId,
        mode: "screenshot",
        candidateCount: result.payload.candidates.length,
      });
    } else {
      await bot.api.sendMessage(user.chatId, result.textFallback);
      await this.recordSessionOutbound(user, result.textFallback, {
        promptId,
        mode: "text_only",
        candidateCount: result.payload.candidates.length,
      });
    }

    return {
      promptId,
      result,
      telegramUserId: user.telegramUserId,
      chatId: user.chatId,
    };
  }

  /**
   * Sends a numbered-mark prompt and awaits the user's deterministic reply (`"2"`,
   * `"#2"`, `"2 number"`, `"Book Now"`, etc.).
   */
  async requestNumberedMarkSelection(
    request: TelegramNumberedMarkRequest,
  ): Promise<TelegramNumberedMarkSelection | null> {
    const sent = await this.sendNumberedMarkPrompt(request);
    const record = this.pendingNumberedMarks.get(sent.telegramUserId);
    if (!record || record.promptId !== sent.promptId) {
      return null;
    }

    return new Promise<TelegramNumberedMarkSelection | null>((resolve) => {
      record.resolveWaiter = resolve;
      if (request.timeoutMs && request.timeoutMs > 0) {
        record.timer = setTimeout(() => {
          if (record.resolved) return;
          record.resolved = true;
          this.pendingNumberedMarks.delete(record.telegramUserId);
          resolve(null);
        }, request.timeoutMs);
      }
    });
  }

  // --------------------------------------------------------------------------
  // Locked-PC Check Helper (§1.1)
  // --------------------------------------------------------------------------

  async checkDesktopLockForTask(
    category: TelegramTaskCategory,
  ): Promise<{ allowed: boolean; locked: boolean; messageHinglish?: string }> {
    if (category !== "desktop") {
      return { allowed: true, locked: false };
    }
    const locked = this.isDesktopLockedFn
      ? Boolean(await this.isDesktopLockedFn())
      : false;
    if (locked) {
      return {
        allowed: false,
        locked: true,
        messageHinglish: DESKTOP_LOCKED_MESSAGE_HINGLISH,
      };
    }
    return { allowed: true, locked: false };
  }

  // --------------------------------------------------------------------------
  // grammY Middleware & Update Handlers
  // --------------------------------------------------------------------------

  private registerHandlers(bot: Bot): void {
    bot.command("start", (ctx) => this.handleStartCommand(ctx));

    bot.command("stop", async (ctx) => {
      const auth = await this.requirePairedMessageUser(ctx);
      if (!auth) return;
      this.recordSessionInbound(auth.user, ctx.message?.text ?? "/stop");
      await this.triggerKillSwitchFromTelegram(
        auth.user,
        "Telegram /stop command received",
        ctx,
      );
    });

    bot.command("screenshots", (ctx) => this.handleScreenshotsCommand(ctx));

    bot.on("callback_query:data", async (ctx) => {
      const from = ctx.from;
      if (!from) return;

      const auth = this.pairingManager.authorizeUser(from.id);
      if (!auth.allowed) {
        await ctx.answerCallbackQuery({
          text: UNPAIRED_USER_REJECTION_HINGLISH.slice(0, 190),
          show_alert: true,
        });
        return;
      }

      const data = ctx.callbackQuery.data;
      if (data.startsWith("ap:")) {
        await this.handleApprovalCallback(ctx, auth.user, data);
        return;
      }
      if (data.startsWith("ho:")) {
        await this.handleHandoverCallback(ctx, auth.user, data);
        return;
      }

      await ctx.answerCallbackQuery({ text: "Unknown action." });
    });

    bot.on("message:voice", (ctx) => this.handleVoiceMessage(ctx));
    bot.on("message:text", (ctx) => this.handleTextMessage(ctx));
  }

  private async handleStartCommand(ctx: Context): Promise<void> {
    const from = ctx.from;
    const chat = ctx.chat;
    if (!from || !chat) return;

    const payload = (typeof ctx.match === "string" ? ctx.match : "").trim();
    if (payload.length > 0) {
      const redemption = this.pairingManager.redeemPairingChallenge({
        payload,
        telegramUserId: from.id,
        chatId: chat.id,
        username: from.username,
        firstName: from.first_name,
      });

      if (!redemption.ok) {
        const failText = this.redactOutboundText(
          `${PAIRING_EXPIRED_OR_INVALID_HINGLISH}\n\n${TELEGRAM_PRIVACY_NOTICE}`,
        );
        await ctx.reply(failText);
        return;
      }

      this.sessionManager.pairSession({
        sessionId: `telegram:${redemption.user.telegramUserId}`,
        userId: redemption.user.telegramUserId,
        channel: "telegram",
        screenshotRepliesEnabled: redemption.user.screenshotRepliesEnabled,
      });
      this.emitStatusChange();
      const safeReply = this.redactOutboundText(redemption.messageHinglish);
      await ctx.reply(safeReply);
      await this.recordSessionOutbound(redemption.user, safeReply, { event: "paired" });
      return;
    }

    const auth = this.pairingManager.authorizeUser(from.id);
    if (!auth.allowed) {
      await ctx.reply(
        this.redactOutboundText(
          `${UNPAIRED_USER_REJECTION_HINGLISH}\n\n${TELEGRAM_PRIVACY_NOTICE}`,
        ),
      );
      return;
    }

    const welcome = this.redactOutboundText(
      [
        "Karta Telegram remote active hai.",
        `Privacy notice: ${TELEGRAM_PRIVACY_NOTICE}`,
        "Commands: '/stop' (emergency stop), '/screenshots on|off'.",
      ].join("\n"),
    );
    await ctx.reply(welcome);
    await this.recordSessionOutbound(auth.user, welcome);
  }

  private async handleScreenshotsCommand(ctx: Context): Promise<void> {
    const auth = await this.requirePairedMessageUser(ctx);
    if (!auth) return;
    const arg = (typeof ctx.match === "string" ? ctx.match : "").trim().toLowerCase();
    this.recordSessionInbound(auth.user, ctx.message?.text ?? "/screenshots");

    if (arg === "on" || arg === "enable" || arg === "true") {
      this.setScreenshotRepliesEnabled(true, auth.user.telegramUserId);
      const reply = this.redactOutboundText(TELEGRAM_SCREENSHOTS_ON_HINGLISH);
      await ctx.reply(reply);
      await this.recordSessionOutbound(auth.user, reply);
      return;
    }

    if (arg === "off" || arg === "disable" || arg === "false") {
      this.setScreenshotRepliesEnabled(false, auth.user.telegramUserId);
      const reply = this.redactOutboundText(TELEGRAM_SCREENSHOTS_OFF_HINGLISH);
      await ctx.reply(reply);
      await this.recordSessionOutbound(auth.user, reply);
      return;
    }

    const current = auth.user.screenshotRepliesEnabled ? "ON" : "OFF";
    const reply = this.redactOutboundText(
      `Screenshot replies abhi ${current} hain. Badalne ke liye '/screenshots on' ya '/screenshots off' bhejein.\n${TELEGRAM_PRIVACY_NOTICE}`,
    );
    await ctx.reply(reply);
    await this.recordSessionOutbound(auth.user, reply);
  }

  private async handleVoiceMessage(ctx: Context): Promise<void> {
    const auth = await this.requirePairedMessageUser(ctx);
    if (!auth) return;

    const voice = ctx.message?.voice;
    if (!voice) return;
    if (!this.onVoiceNote) {
      const reply = this.redactOutboundText(
        "Voice note transcription abhi configured nahi hai. Kripya text message bhejein.",
      );
      await ctx.reply(reply);
      await this.recordSessionOutbound(auth.user, reply);
      return;
    }

    let audioBytes: Uint8Array;
    try {
      audioBytes = await this.downloadVoiceFile(voice.file_id, {
        mimeType: voice.mime_type,
        durationSeconds: voice.duration,
      });
    } catch {
      const errReply = this.redactOutboundText(
        "Voice note download nahi ho paaya. Kripya dobara bhejein ya text likhein.",
      );
      await ctx.reply(errReply);
      await this.recordSessionOutbound(auth.user, errReply);
      return;
    }

    const transcriptResult = await this.onVoiceNote({
      audioBuffer: Buffer.from(audioBytes),
      fileId: voice.file_id,
      mimeType: voice.mime_type,
      durationSeconds: voice.duration,
      telegramUserId: auth.user.telegramUserId,
      chatId: auth.user.chatId,
    });

    const transcript =
      typeof transcriptResult === "string"
        ? transcriptResult.trim()
        : transcriptResult.transcript.trim();

    if (!transcript) {
      const emptyReply = this.redactOutboundText(
        "Voice note samajh nahi aaya. Kripya dubara bolkar ya text mein bhejein.",
      );
      await ctx.reply(emptyReply);
      await this.recordSessionOutbound(auth.user, emptyReply);
      return;
    }

    await this.handleAuthorizedInputText(ctx, auth.user, transcript, "voice");
  }

  private async handleTextMessage(ctx: Context): Promise<void> {
    const auth = await this.requirePairedMessageUser(ctx);
    if (!auth) return;
    const text = ctx.message?.text?.trim() ?? "";
    if (!text) return;

    if (text.startsWith("/")) {
      const reply = this.redactOutboundText(
        "Available commands: /stop, /screenshots on, /screenshots off",
      );
      await ctx.reply(reply);
      await this.recordSessionOutbound(auth.user, reply);
      return;
    }

    await this.handleAuthorizedInputText(ctx, auth.user, text, "text");
  }

  private async tryResolvePendingHandoverInput(
    ctx: Context,
    user: PairedTelegramUser,
    text: string,
    inputKind: "text" | "voice",
  ): Promise<boolean> {
    const pendingHandover = this.findPendingHandoverForUser(user.telegramUserId);
    if (!pendingHandover) return false;

    if (CONTINUE_HANDOVER_RE.test(text)) {
      await this.resolvePendingHandover(
        pendingHandover,
        "continue",
        inputKind,
        user.telegramUserId,
      );
      const ack = this.redactOutboundText(
        "Theek hai — Karta ab aage continue kar raha hai.",
      );
      await ctx.reply(ack);
      await this.recordSessionOutbound(user, ack, {
        handoverId: pendingHandover.handoverId,
      });
      return true;
    }

    if (ABORT_HANDOVER_RE.test(text)) {
      await this.resolvePendingHandover(
        pendingHandover,
        "abort",
        inputKind,
        user.telegramUserId,
      );
      const ack = this.redactOutboundText("Handover cancel kar diya gaya hai.");
      await ctx.reply(ack);
      await this.recordSessionOutbound(user, ack, {
        handoverId: pendingHandover.handoverId,
      });
      return true;
    }

    return false;
  }

  private async tryResolvePendingNumberedMarkInput(
    ctx: Context,
    user: PairedTelegramUser,
    text: string,
  ): Promise<boolean> {
    const pendingMark = this.pendingNumberedMarks.get(user.telegramUserId);
    if (!pendingMark || pendingMark.resolved) return false;

    const parsed = parseNumberedMarkReply(text, pendingMark.candidates);
    if (parsed.matched) {
      pendingMark.resolved = true;
      if (pendingMark.timer) clearTimeout(pendingMark.timer);
      this.pendingNumberedMarks.delete(user.telegramUserId);

      const selection: TelegramNumberedMarkSelection = {
        promptId: pendingMark.promptId,
        candidate: parsed.candidate,
        rawReply: text,
        matchType: parsed.matchType,
        telegramUserId: user.telegramUserId,
        respondedAt: new Date(this.now()).toISOString(),
      };
      pendingMark.resolveWaiter?.(selection);
      await this.onNumberedMarkSelected?.(selection);

      const confirm = this.redactOutboundText(
        `#${parsed.candidate.index} (${parsed.candidate.label}) select kiya gaya.`,
      );
      await ctx.reply(confirm);
      await this.recordSessionOutbound(user, confirm, {
        promptId: pendingMark.promptId,
        selectedIndex: parsed.candidate.index,
      });
      return true;
    }

    const hint = this.redactOutboundText(parsed.hintHinglish);
    await ctx.reply(hint);
    await this.recordSessionOutbound(user, hint, {
      promptId: pendingMark.promptId,
      parseFailure: parsed.reason,
    });
    return true;
  }

  private async handleAuthorizedInputText(
    ctx: Context,
    user: PairedTelegramUser,
    text: string,
    inputKind: "text" | "voice",
  ): Promise<void> {
    this.recordSessionInbound(user, text, { inputKind });

    if (KILL_SWITCH_TEXT_RE.test(text)) {
      await this.triggerKillSwitchFromTelegram(
        user,
        `Telegram ${inputKind} kill-switch phrase: "${text}"`,
        ctx,
      );
      return;
    }

    // §5.4 HARD INVARIANT: NEVER approve T3 via voice or text.
    const pendingT3 = this.findPendingApprovalForUser(user.telegramUserId, "T3");
    if (
      pendingT3 &&
      !APPROVAL_NEGATIVE_RE.test(text) &&
      (APPROVAL_AFFIRMATIVE_RE.test(text) || APPROVAL_INTENT_WORD_RE.test(text))
    ) {
      const refusal =
        inputKind === "voice"
          ? T3_VOICE_REFUSAL_MESSAGE_HINGLISH
          : TELEGRAM_T3_TEXT_REFUSAL_HINGLISH;
      const safeRefusal = this.redactOutboundText(refusal);
      await ctx.reply(safeRefusal);
      await this.recordSessionOutbound(user, safeRefusal, {
        approvalId: pendingT3.approvalId,
        t3NonButtonRejected: true,
        inputKind,
      });
      return;
    }

    if (await this.tryResolvePendingHandoverInput(ctx, user, text, inputKind)) {
      return;
    }

    if (await this.tryResolvePendingNumberedMarkInput(ctx, user, text)) {
      return;
    }

    // Denying T2/T3 via text/voice is always safe; only approving T3 requires an inline button (§5.4).
    const pendingApproval = this.findPendingApprovalForUser(user.telegramUserId);
    if (pendingApproval && APPROVAL_NEGATIVE_RE.test(text)) {
      await this.resolvePendingApproval(
        pendingApproval,
        false,
        false,
        false,
        `Rejected via Telegram ${inputKind} message`,
      );
      const ack = this.redactOutboundText(
        `${pendingApproval.tier} action reject kar diya gaya (${pendingApproval.summaryHinglish}).`,
      );
      await ctx.reply(ack);
      await this.recordSessionOutbound(user, ack, {
        approvalId: pendingApproval.approvalId,
        tier: pendingApproval.tier,
      });
      return;
    }

    // Locked-PC check BEFORE desktop actions (§1.1).
    const category = await this.classifyTaskFn(text);
    const lockCheck = await this.checkDesktopLockForTask(category);
    if (!lockCheck.allowed) {
      const lockedReply = this.redactOutboundText(
        lockCheck.messageHinglish ?? DESKTOP_LOCKED_MESSAGE_HINGLISH,
      );
      await ctx.reply(lockedReply);
      await this.recordSessionOutbound(user, lockedReply, {
        refusedDueToLock: true,
        category,
      });
      return;
    }

    if (!this.onCommand) return;

    const result = await this.onCommand({
      text,
      inputKind,
      category,
      telegramUserId: user.telegramUserId,
      chatId: user.chatId,
      sessionId: `telegram:${user.telegramUserId}`,
      user,
    });
    const replyText = typeof result === "string" ? result : result?.replyHinglish;
    if (replyText && replyText.trim().length > 0) {
      const safeReply = this.redactOutboundText(replyText);
      await ctx.reply(safeReply);
      await this.recordSessionOutbound(user, safeReply, { category });
    }
  }

  private async handleApprovalCallback(
    ctx: Context,
    user: PairedTelegramUser,
    data: string,
  ): Promise<void> {
    // Format: ap:<y|n>:<slotId>:<nonce>
    const parts = data.split(":");
    if (parts.length !== 4) {
      await ctx.answerCallbackQuery({ text: "Invalid approval token.", show_alert: true });
      return;
    }

    const [, verb, slotId, nonce] = parts;
    if (verb !== "y" && verb !== "n") {
      await ctx.answerCallbackQuery({
        text: "Invalid approval action.",
        show_alert: true,
      });
      return;
    }
    const record = slotId ? this.pendingApprovals.get(slotId) : undefined;
    if (!record || record.resolved) {
      await ctx.answerCallbackQuery({
        text: "Yeh approval pehle hi process ya expire ho chuka hai.",
        show_alert: true,
      });
      return;
    }

    // Verify recipient matches paired user and one-time nonce matches in constant time
    if (record.telegramUserId !== user.telegramUserId) {
      await ctx.answerCallbackQuery({
        text: UNPAIRED_USER_REJECTION_HINGLISH.slice(0, 190),
        show_alert: true,
      });
      return;
    }

    if (!nonce || !safeEqualString(record.nonce, nonce)) {
      await ctx.answerCallbackQuery({
        text: "Approval nonce invalid ya replay hai — reject kiya gaya.",
        show_alert: true,
      });
      return;
    }

    const approved = verb === "y";
    await this.resolvePendingApproval(
      record,
      approved,
      true,
      true,
      approved
        ? `Approved via Telegram inline button (${record.tier} fresh confirmation).`
        : `Rejected via Telegram inline button (${record.tier}).`,
    );

    const statusLine = approved
      ? `✅ ${record.tier} action approved: ${record.summaryHinglish}`
      : `❌ ${record.tier} action rejected: ${record.summaryHinglish}`;
    const safeStatus = this.redactOutboundText(statusLine);

    await ctx.answerCallbackQuery({
      text: approved ? "Approved ✅" : "Rejected ❌",
    });
    await ctx.reply(safeStatus);
    await this.recordSessionOutbound(user, safeStatus, {
      approvalId: record.approvalId,
      tier: record.tier,
      approved,
    });
  }

  private async handleHandoverCallback(
    ctx: Context,
    user: PairedTelegramUser,
    data: string,
  ): Promise<void> {
    // Format: ho:<c|a>:<slotId>:<nonce>
    const parts = data.split(":");
    if (parts.length !== 4) {
      await ctx.answerCallbackQuery({ text: "Invalid handover token.", show_alert: true });
      return;
    }

    const [, verb, slotId, nonce] = parts;
    if (verb !== "c" && verb !== "a") {
      await ctx.answerCallbackQuery({
        text: "Invalid handover action.",
        show_alert: true,
      });
      return;
    }
    const record = slotId ? this.pendingHandovers.get(slotId) : undefined;
    if (!record || record.resolved) {
      await ctx.answerCallbackQuery({
        text: "Yeh handover pehle hi complete ho chuka hai.",
        show_alert: true,
      });
      return;
    }

    if (record.telegramUserId !== user.telegramUserId) {
      await ctx.answerCallbackQuery({
        text: UNPAIRED_USER_REJECTION_HINGLISH.slice(0, 190),
        show_alert: true,
      });
      return;
    }

    if (!nonce || !safeEqualString(record.nonce, nonce)) {
      await ctx.answerCallbackQuery({
        text: "Invalid handover nonce.",
        show_alert: true,
      });
      return;
    }

    const action: "continue" | "abort" = verb === "c" ? "continue" : "abort";
    await this.resolvePendingHandover(record, action, "button", user.telegramUserId);

    const statusLine =
      action === "continue"
        ? "Theek hai — Karta ab aage continue kar raha hai."
        : "Handover abort kar diya gaya hai.";
    const safeStatus = this.redactOutboundText(statusLine);

    await ctx.answerCallbackQuery({
      text: action === "continue" ? "Continuing ▶️" : "Aborted ❌",
    });
    await ctx.reply(safeStatus);
    await this.recordSessionOutbound(user, safeStatus, {
      handoverId: record.handoverId,
      action,
    });
  }

  private async triggerKillSwitchFromTelegram(
    user: PairedTelegramUser,
    reason: string,
    ctx: Context,
  ): Promise<void> {
    const timestamp = new Date(this.now()).toISOString();

    // Fail-closed: cancel every pending approval, handover, and numbered-mark waiter immediately!
    for (const approval of Array.from(this.pendingApprovals.values())) {
      await this.resolvePendingApproval(
        approval,
        false,
        false,
        false,
        "Cancelled by Telegram /stop kill switch.",
      );
    }
    for (const handover of Array.from(this.pendingHandovers.values())) {
      await this.resolvePendingHandover(
        handover,
        "abort",
        "kill_switch",
        user.telegramUserId,
      );
    }
    for (const [uid, mark] of Array.from(this.pendingNumberedMarks.entries())) {
      mark.resolved = true;
      if (mark.timer) clearTimeout(mark.timer);
      this.pendingNumberedMarks.delete(uid);
      mark.resolveWaiter?.(null);
    }

    await this.onKillSwitch?.({
      source: "telegram",
      reason,
      telegramUserId: user.telegramUserId,
      chatId: user.chatId,
      timestamp,
    });

    const confirm = this.redactOutboundText(TELEGRAM_KILL_SWITCH_CONFIRMED_HINGLISH);
    await ctx.reply(confirm);
    await this.recordSessionOutbound(user, confirm, { killSwitch: true });
  }

  // --------------------------------------------------------------------------
  // Internal Helpers & Redaction Transformer
  // --------------------------------------------------------------------------

  private createRedactionTransformer(): Transformer {
    return (prev, method, payload, signal) => {
      const sanitizedPayload = this.sanitizeOutboundApiPayload(
        method,
        payload as Record<string, unknown>,
      );
      return prev(method, sanitizedPayload as typeof payload, signal);
    };
  }

  private sanitizeOutboundApiPayload(
    method: string,
    payload: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!payload || typeof payload !== "object") return payload;
    const copy: Record<string, unknown> = { ...payload };

    if (typeof copy["text"] === "string") {
      copy["text"] = this.redactOutboundText(copy["text"]);
    }
    if (typeof copy["caption"] === "string") {
      copy["caption"] = this.redactOutboundText(copy["caption"]);
    }
    if (method === "answerCallbackQuery" && typeof copy["text"] === "string") {
      copy["text"] = this.redactOutboundText(copy["text"]).slice(0, 200);
    }
    return copy;
  }

  private redactOutboundText(text: string): string {
    let result = this.redactTextFn ? this.redactTextFn(text) : text;
    // Defense-in-depth: NEVER allow the Telegram bot token itself to leak in any message!
    if (this.activeBotToken && result.includes(this.activeBotToken)) {
      result = result.split(this.activeBotToken).join("[vault:telegram_bot_token]");
    }
    return result;
  }

  private async resolveBotToken(): Promise<string | null> {
    if (this.directBotToken) {
      return this.directBotToken;
    }
    if (this.vault) {
      return readTelegramBotToken(this.vault, this.vaultKey);
    }
    return null;
  }

  private async downloadVoiceFile(
    fileId: string,
    meta: { mimeType?: string; durationSeconds?: number },
  ): Promise<Uint8Array> {
    if (this.fetchVoiceBufferFn) {
      return this.fetchVoiceBufferFn(fileId, meta);
    }
    const bot = this.requireBot();
    const token = this.activeBotToken;
    if (!token) {
      throw new Error("Bot token not initialized for voice file download.");
    }
    const fileInfo = await bot.api.getFile(fileId);
    if (!fileInfo.file_path) {
      throw new Error(`Telegram getFile returned no file_path for "${fileId}".`);
    }
    const url = `https://api.telegram.org/file/bot${token}/${fileInfo.file_path}`;
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Telegram voice download failed with HTTP ${response.status}.`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  private async requirePairedMessageUser(
    ctx: Context,
  ): Promise<{ user: PairedTelegramUser } | null> {
    const from = ctx.from;
    if (!from) return null;
    const auth = this.pairingManager.authorizeUser(from.id);
    if (!auth.allowed) {
      await ctx.reply(this.redactOutboundText(UNPAIRED_USER_REJECTION_HINGLISH));
      return null;
    }
    // Keep session manager synced in case paired store was updated externally.
    if (!this.sessionManager.getSession(`telegram:${auth.user.telegramUserId}`)?.paired) {
      this.sessionManager.pairSession({
        sessionId: `telegram:${auth.user.telegramUserId}`,
        userId: auth.user.telegramUserId,
        channel: "telegram",
        screenshotRepliesEnabled: auth.user.screenshotRepliesEnabled,
      });
    }
    return { user: auth.user };
  }

  private resolveRecipientUser(
    telegramUserId?: string | number,
  ): PairedTelegramUser {
    if (telegramUserId !== undefined) {
      const user = this.pairingManager.getPairedUser(telegramUserId);
      if (!user) {
        throw new Error(
          `Telegram user "${String(telegramUserId)}" is not paired. Refusing outbound message (§5.5).`,
        );
      }
      return user;
    }
    const users = this.pairingManager.listPairedUsers();
    if (users.length === 0) {
      throw new Error(
        "No paired Telegram users available. Pair a user via QR code first (§5.5).",
      );
    }
    return users[0]!;
  }

  private requireBot(): Bot {
    if (!this.bot) {
      throw new Error("TelegramRemoteAdapter is not initialized. Call init() first.");
    }
    return this.bot;
  }

  private formatApprovalCardText(request: TelegramApprovalCardRequest): string {
    const header =
      request.tier === "T3"
        ? "🔐 [T3 APPROVAL — HIGH RISK]"
        : "🛡️ [T2 APPROVAL]";
    const lines = [header, `Action: ${request.summaryHinglish}`];
    if (request.domainOrApp) {
      lines.push(`Target: ${request.domainOrApp}`);
    } else if (request.url) {
      lines.push(`Target: ${request.url}`);
    } else if (request.targetDescription) {
      lines.push(`Target: ${request.targetDescription}`);
    }
    if (request.actionSummary) {
      lines.push(`Type: ${request.actionSummary}`);
    }
    if (request.tier === "T3") {
      lines.push(
        "⚠️ T3 fresh confirmation required: sirf neeche diye button par tap karein (voice/text approval disabled hai).",
      );
    } else {
      lines.push("Approve ya Reject button par tap karein.");
    }
    return lines.join("\n");
  }

  private findPendingApprovalById(
    approvalId: string,
  ): PendingApprovalRecord | undefined {
    for (const rec of this.pendingApprovals.values()) {
      if (rec.approvalId === approvalId && !rec.resolved) return rec;
    }
    return undefined;
  }

  private findPendingApprovalForUser(
    telegramUserId: string,
    tier?: DesktopApprovalTier,
  ): PendingApprovalRecord | undefined {
    for (const rec of this.pendingApprovals.values()) {
      if (rec.resolved) continue;
      if (rec.telegramUserId !== telegramUserId) continue;
      if (tier && rec.tier !== tier) continue;
      return rec;
    }
    return undefined;
  }

  private findPendingHandoverById(
    handoverId: string,
  ): PendingHandoverRecord | undefined {
    for (const rec of this.pendingHandovers.values()) {
      if (rec.handoverId === handoverId && !rec.resolved) return rec;
    }
    return undefined;
  }

  private findPendingHandoverForUser(
    telegramUserId: string,
  ): PendingHandoverRecord | undefined {
    for (const rec of this.pendingHandovers.values()) {
      if (!rec.resolved && rec.telegramUserId === telegramUserId) return rec;
    }
    return undefined;
  }

  private async resolvePendingApproval(
    record: PendingApprovalRecord,
    approved: boolean,
    freshConfirmation: boolean,
    nonceVerified: boolean,
    reason?: string,
  ): Promise<void> {
    if (record.resolved) return;
    record.resolved = true;
    if (record.timer) clearTimeout(record.timer);
    this.pendingApprovals.delete(record.slotId);

    const decision: TelegramApprovalDecision = {
      approvalId: record.approvalId,
      taskId: record.taskId,
      tier: record.tier,
      approved,
      channel: "telegram",
      freshConfirmation,
      nonceVerified,
      telegramUserId: record.telegramUserId,
      chatId: record.chatId,
      reason,
      respondedAt: new Date(this.now()).toISOString(),
    };
    record.resolveWaiter?.(decision);
    await this.onApprovalDecision?.(decision);
  }

  private async resolvePendingHandover(
    record: PendingHandoverRecord,
    action: "continue" | "abort",
    resolvedVia: TelegramHandoverResolution["resolvedVia"],
    telegramUserId?: string,
  ): Promise<void> {
    if (record.resolved) return;
    record.resolved = true;
    if (record.timer) clearTimeout(record.timer);
    this.pendingHandovers.delete(record.slotId);

    const resolution: TelegramHandoverResolution = {
      handoverId: record.handoverId,
      taskId: record.taskId,
      reason: record.reason,
      action,
      resolvedVia,
      telegramUserId,
      respondedAt: new Date(this.now()).toISOString(),
    };
    record.resolveWaiter?.(resolution);
    await this.onHandoverResolved?.(resolution);
  }

  private recordSessionInbound(
    user: PairedTelegramUser,
    text: string,
    metadata?: Record<string, unknown>,
  ): void {
    const sessionId = `telegram:${user.telegramUserId}`;
    if (!this.sessionManager.getSession(sessionId)?.paired) {
      this.sessionManager.pairSession({
        sessionId,
        userId: user.telegramUserId,
        channel: "telegram",
        screenshotRepliesEnabled: user.screenshotRepliesEnabled,
      });
    }
    this.sessionManager.receiveMessage(sessionId, text, metadata);
  }

  private async recordSessionOutbound(
    user: PairedTelegramUser,
    text: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = `telegram:${user.telegramUserId}`;
    if (!this.sessionManager.getSession(sessionId)?.paired) {
      this.sessionManager.pairSession({
        sessionId,
        userId: user.telegramUserId,
        channel: "telegram",
        screenshotRepliesEnabled: user.screenshotRepliesEnabled,
      });
    }
    await this.sessionManager.sendReply(sessionId, text, metadata);
  }

  private syncPairedUsersToSessions(): void {
    for (const user of this.pairingManager.listPairedUsers()) {
      this.sessionManager.pairSession({
        sessionId: `telegram:${user.telegramUserId}`,
        userId: user.telegramUserId,
        channel: "telegram",
        screenshotRepliesEnabled: user.screenshotRepliesEnabled,
      });
    }
  }

  private buildStatusSnapshot(configured: boolean): TelegramStatus {
    const pairedDevices = this.pairingManager.listPairedDevices();
    const screenshotRepliesEnabled =
      pairedDevices.length === 0
        ? true
        : pairedDevices.some((d) => d.screenshotRepliesEnabled);

    return TelegramStatusSchema.parse({
      configured,
      running: this.running,
      botUsername: this.resolvedBotUsername,
      pairedDevices,
      screenshotRepliesEnabled,
      privacyNotice: TELEGRAM_PRIVACY_NOTICE_TEXT,
      activePairing: this.pairingManager.getActivePairingPayload(),
    });
  }

  private emitStatusChange(): void {
    if (!this.onStatusChange) return;
    this.onStatusChange(this.getStatus());
  }

  private clearAllPendingTimers(): void {
    for (const rec of this.pendingApprovals.values()) {
      if (rec.timer) clearTimeout(rec.timer);
    }
    for (const rec of this.pendingHandovers.values()) {
      if (rec.timer) clearTimeout(rec.timer);
    }
    for (const rec of this.pendingNumberedMarks.values()) {
      if (rec.timer) clearTimeout(rec.timer);
    }
  }
}

// ============================================================================
// Offline Test Helper: Recorded grammY API Transformer
// ============================================================================

export interface RecordedTelegramApiCall {
  method: string;
  payload: Record<string, unknown>;
}

/**
 * Constructs a complete, schema-valid grammY `BotFullInfo` object for offline tests
 * (avoids calling Telegram `getMe` over the network).
 */
export function createOfflineBotInfo(
  overrides: Partial<BotFullInfo> = {},
): BotFullInfo {
  return {
    id: 999000111,
    is_bot: true,
    first_name: "Karta Test Bot",
    username: "karta_test_bot",
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_guest_queries: false,
    supports_inline_queries: false,
    needs_inline_query_location: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: false,
    allows_users_to_create_topics: false,
    has_topic_sidebar: false,
    can_manage_bots: false,
    supports_join_request_queries: false,
    ...overrides,
  };
}

/**
 * Creates a zero-network grammY `Transformer` that records every outbound Telegram
 * Bot API call and returns spec-compatible stub responses. Ideal for unit & eval tests.
 */
export function createOfflineTelegramApiTransformer(): {
  calls: RecordedTelegramApiCall[];
  transformer: Transformer;
  reset: () => void;
} {
  const calls: RecordedTelegramApiCall[] = [];
  let messageSeq = 100;

  const transformer: Transformer = async (_prev, method, payload) => {
    const recordPayload =
      payload && typeof payload === "object"
        ? { ...(payload as Record<string, unknown>) }
        : {};
    calls.push({ method, payload: recordPayload });

    if (method === "getMe") {
      return {
        ok: true,
        result: createOfflineBotInfo(),
      } as never;
    }

    if (method === "answerCallbackQuery") {
      return { ok: true, result: true } as never;
    }

    if (method === "getFile") {
      return {
        ok: true,
        result: {
          file_id: String(recordPayload["file_id"] ?? "file_1"),
          file_unique_id: "uniq_1",
          file_path: "voice/sample.ogg",
        },
      } as never;
    }

    messageSeq += 1;
    return {
      ok: true,
      result: {
        message_id: messageSeq,
        date: Math.floor(Date.now() / 1000),
        chat: {
          id: Number(recordPayload["chat_id"] ?? 1),
          type: "private",
        },
        text:
          typeof recordPayload["text"] === "string"
            ? recordPayload["text"]
            : undefined,
        caption:
          typeof recordPayload["caption"] === "string"
            ? recordPayload["caption"]
            : undefined,
      },
    } as never;
  };

  return {
    calls,
    transformer,
    reset: () => {
      calls.length = 0;
    },
  };
}
