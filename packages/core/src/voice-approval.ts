import crypto from "node:crypto";
import {
  ApprovalResponseSchema,
  VoiceApprovalContextSchema,
  VoiceApprovalDecisionSchema,
  type ActiveAudioSession,
  type ApprovalHandler,
  type ApprovalRequest,
  type ApprovalResponse,
  type AsrBackend,
  type AudioPlaybackStatus,
  type SafetyTier,
  type VoiceApprovalDecision,
} from "@anvikta-labs/karta-shared";
import type { VoiceAudioInput, VoiceDriver } from "@anvikta-labs/karta-drivers";
import {
  evaluateVoiceApprovalGuard,
  isKillSwitchPhrase,
  normalizeHinglishText,
} from "@anvikta-labs/karta-voice-nlu";

export type PushToTalkSource = "hotkey" | "ui_tap" | "cli";

export interface PushToTalkSession {
  readonly token: string;
  readonly source: PushToTalkSource;
  readonly startedAt: string;
  readonly expiresAt?: string;
}

export interface VoiceKillSwitchEvent {
  transcript: string;
  normalizedTranscript: string;
  reason: string;
  timestamp: string;
}

export interface AudioPlaybackInterlockState {
  kartaAudioPlaying: boolean;
  browserAudioPlaying: boolean;
  hostAudioPlaying: boolean;
  activeAudioSessions: ActiveAudioSession[];
  checkFailed?: boolean;
}

export interface VoiceApprovalControllerOptions {
  /** Optional `VoiceDriver` used to query live WASAPI `voice.playback_status` (and optional audio transcription). */
  voiceDriver?: Pick<VoiceDriver, "getPlaybackStatus"> &
    Partial<Pick<VoiceDriver, "transcribe">>;
  /** Optional custom playback status provider (takes precedence over `voiceDriver.getPlaybackStatus`, useful for tests). */
  playbackStatusProvider?: () =>
    | Promise<AudioPlaybackStatus>
    | AudioPlaybackStatus;
  /** Optional list of PIDs (e.g. Karta Edge PID) passed to `voice.playback_status`. */
  monitoredPids?: readonly number[];
  /** Default PTT session TTL in ms (default: 30000; pass `0` for no auto-expiry). */
  defaultPttTtlMs?: number;
  /**
   * When `true`, callers MUST pass the active `pushToTalkToken` explicitly on every
   * `evaluateTranscript` call (default: `false`, meaning an active PTT session suffices
   * unless a mismatched token is passed).
   */
  requireExplicitToken?: boolean;
  /**
   * Fail-closed when live WASAPI playback status check errors (default: `true`,
   * treating audio as playing so voice approval cannot bypass interlock on host error).
   */
  failClosedOnPlaybackCheckError?: boolean;
  /** Invoked immediately whenever a kill-switch phrase (`ruko`, `stop`, `band karo`, `रुको`) is detected, even without PTT. */
  onKillSwitch?: (event: VoiceKillSwitchEvent) => void | Promise<void>;
}

export interface EvaluateVoiceApprovalParams {
  tier: SafetyTier;
  actionSummary: string;
  /** Token returned by `beginPushToTalk()`. If omitted, rejected when `requireExplicitToken` is true or no PTT is active. */
  pushToTalkToken?: string;
  /** Set `false` to skip querying live WASAPI playback status (browser audio flag still applies). Default: `true`. */
  checkLivePlayback?: boolean;
}

export interface VoiceApprovalHandlerOptions {
  /**
   * Captures a push-to-talk voice approval transcript from the user.
   * Returning `null` indicates the user declined voice and prefers UI/Telegram fallback.
   */
  captureTranscript?: (
    request: ApprovalRequest,
    controller: VoiceApprovalController,
  ) =>
    | Promise<{ transcript: string; pushToTalkToken?: string } | null>
    | { transcript: string; pushToTalkToken?: string }
    | null;
  /**
   * When `true` (default), falls back to `uiOrTelegramFallback` if voice approval is
   * blocked/unavailable/ambiguous (e.g., T3, audio playing, no PTT, ambiguous speech).
   * Explicit `"denied"` and `"kill_switch"` NEVER fall back to approving.
   */
  fallbackOnVoiceUnavailable?: boolean;
  /** Optional observer called with every `VoiceApprovalDecision`. */
  onDecision?: (
    decision: VoiceApprovalDecision,
    request: ApprovalRequest,
  ) => void;
}

const DEFAULT_PTT_TTL_MS = 30_000;

interface ActivePttInternal {
  session: PushToTalkSession;
  expiresAtMs?: number;
}

/**
 * Enforces ALL Architecture v6.1 §5.4 voice-approval security invariants end-to-end:
 * 1. Explicit push-to-talk session token required (`beginPushToTalk` / `endPushToTalk`).
 *    Always-on voice (`"haan"` from a video/webpage) is NEVER accepted (`rejected_no_ptt`).
 * 2. Live audio playback interlock: checks BOTH `setKartaBrowserAudioPlaying(bool)` AND
 *    live WASAPI `voiceDriver.getPlaybackStatus()`. While Karta's browser or apps are
 *    playing audio, voice approval is TURNED OFF (`rejected_audio_playing`).
 * 3. T3 NEVER accepts voice alone (`rejected_t3_requires_ui_or_telegram`).
 * 4. Instant kill-switch (`"ruko"` / `"stop"` / `"band karo"` / `"रुको"`) triggers
 *    `onKillSwitch()` immediately even WITHOUT PTT or while audio is playing.
 */
export class VoiceApprovalController {
  private readonly voiceDriver?: VoiceApprovalControllerOptions["voiceDriver"];
  private readonly playbackStatusProvider?: VoiceApprovalControllerOptions["playbackStatusProvider"];
  private readonly monitoredPids?: readonly number[];
  private readonly defaultPttTtlMs: number;
  private readonly requireExplicitToken: boolean;
  private readonly failClosedOnPlaybackCheckError: boolean;
  private readonly onKillSwitch?: VoiceApprovalControllerOptions["onKillSwitch"];

  private activePtt: ActivePttInternal | null = null;
  private kartaBrowserAudioPlaying = false;
  private killSwitchTriggeredCount = 0;

  constructor(options: VoiceApprovalControllerOptions = {}) {
    this.voiceDriver = options.voiceDriver;
    this.playbackStatusProvider = options.playbackStatusProvider;
    this.monitoredPids = options.monitoredPids;
    this.defaultPttTtlMs = options.defaultPttTtlMs ?? DEFAULT_PTT_TTL_MS;
    this.requireExplicitToken = options.requireExplicitToken ?? false;
    this.failClosedOnPlaybackCheckError =
      options.failClosedOnPlaybackCheckError ?? true;
    this.onKillSwitch = options.onKillSwitch;
  }

  /**
   * Starts a push-to-talk session (hotkey hold, UI tap, or CLI PTT prompt) and
   * returns an unforgeable session token required to authorize T2 voice approval.
   */
  beginPushToTalk(opts?: {
    source?: PushToTalkSource;
    ttlMs?: number;
  }): PushToTalkSession {
    const now = Date.now();
    const ttlMs = opts?.ttlMs ?? this.defaultPttTtlMs;
    const expiresAtMs = ttlMs > 0 ? now + ttlMs : undefined;
    const session: PushToTalkSession = Object.freeze({
      token: crypto.randomUUID(),
      source: opts?.source ?? "hotkey",
      startedAt: new Date(now).toISOString(),
      ...(expiresAtMs !== undefined
        ? { expiresAt: new Date(expiresAtMs).toISOString() }
        : {}),
    });
    this.activePtt = { session, expiresAtMs };
    return session;
  }

  /**
   * Ends the active push-to-talk session. If `token` is provided, only ends the
   * session when it matches the active token.
   */
  endPushToTalk(token?: string): boolean {
    const active = this.getActivePushToTalk();
    if (!active) return false;
    if (token !== undefined && active.token !== token) {
      return false;
    }
    this.activePtt = null;
    return true;
  }

  getActivePushToTalk(): PushToTalkSession | null {
    if (!this.activePtt) return null;
    if (
      this.activePtt.expiresAtMs !== undefined &&
      Date.now() > this.activePtt.expiresAtMs
    ) {
      this.activePtt = null;
      return null;
    }
    return this.activePtt.session;
  }

  isPushToTalkActive(token?: string): boolean {
    const active = this.getActivePushToTalk();
    if (!active) return false;
    if (token !== undefined) {
      return token.length > 0 && active.token === token;
    }
    return !this.requireExplicitToken;
  }

  /**
   * Toggles the browser-side playback interlock flag (e.g. when Karta's Edge instance
   * plays media/video/audio). While `true`, voice approvals are turned off (§5.4).
   */
  setKartaBrowserAudioPlaying(playing: boolean): void {
    this.kartaBrowserAudioPlaying = Boolean(playing);
  }

  isKartaBrowserAudioPlaying(): boolean {
    return this.kartaBrowserAudioPlaying;
  }

  getKillSwitchTriggeredCount(): number {
    return this.killSwitchTriggeredCount;
  }

  /**
   * Checks BOTH the Karta browser audio flag AND live Windows WASAPI playback
   * sessions (`voice.playback_status`). Fails closed if the host query errors.
   */
  async checkAudioPlaybackInterlock(opts?: {
    checkLivePlayback?: boolean;
  }): Promise<AudioPlaybackInterlockState> {
    const browserAudioPlaying = this.kartaBrowserAudioPlaying;
    let hostAudioPlaying = false;
    let activeAudioSessions: ActiveAudioSession[] = [];
    let checkFailed = false;

    const shouldCheckLive = opts?.checkLivePlayback !== false;
    if (shouldCheckLive && (this.playbackStatusProvider || this.voiceDriver)) {
      try {
        const status = this.playbackStatusProvider
          ? await this.playbackStatusProvider()
          : await this.voiceDriver!.getPlaybackStatus(
              this.monitoredPids
                ? { monitoredPids: this.monitoredPids }
                : undefined,
            );
        hostAudioPlaying = Boolean(status.kartaAudioPlaying);
        activeAudioSessions = [...(status.activeAudioSessions ?? [])];
      } catch {
        checkFailed = true;
        if (this.failClosedOnPlaybackCheckError) {
          hostAudioPlaying = true;
        }
      }
    }

    return {
      kartaAudioPlaying: browserAudioPlaying || hostAudioPlaying,
      browserAudioPlaying,
      hostAudioPlaying,
      activeAudioSessions,
      ...(checkFailed ? { checkFailed: true } : {}),
    };
  }

  /**
   * Evaluates a spoken transcript against ALL §5.4 security invariants:
   * 1. Kill switch (`ruko` / `stop` / `band karo`) fires immediately EVEN WITHOUT PTT.
   * 2. T3 NEVER accepts voice alone (`rejected_t3_requires_ui_or_telegram`).
   * 3. Active valid push-to-talk token required (`rejected_no_ptt`).
   * 4. Audio playback interlock must be clear (`rejected_audio_playing`).
   */
  async evaluateTranscript(
    transcript: string,
    params: EvaluateVoiceApprovalParams,
  ): Promise<VoiceApprovalDecision> {
    const normalizedTranscript = normalizeHinglishText(transcript);

    // Instant kill-switch check FIRST — works even without PTT or during audio playback
    if (isKillSwitchPhrase(transcript)) {
      this.killSwitchTriggeredCount += 1;
      const decision = VoiceApprovalDecisionSchema.parse(
        evaluateVoiceApprovalGuard(transcript, {
          tier: params.tier,
          pushToTalkActive: false,
          kartaAudioPlaying: this.kartaBrowserAudioPlaying,
          actionSummary: params.actionSummary || "action",
        }),
      );
      await this.onKillSwitch?.({
        transcript,
        normalizedTranscript,
        reason: decision.reason,
        timestamp: new Date().toISOString(),
      });
      return decision;
    }

    const activePtt = this.getActivePushToTalk();
    const pushToTalkActive = this.isPushToTalkActive(params.pushToTalkToken);

    const playback = await this.checkAudioPlaybackInterlock({
      checkLivePlayback: params.checkLivePlayback,
    });

    const context = VoiceApprovalContextSchema.parse({
      tier: params.tier,
      pushToTalkActive,
      ...(pushToTalkActive && activePtt
        ? { pushToTalkToken: activePtt.token }
        : {}),
      kartaAudioPlaying: playback.kartaAudioPlaying,
      actionSummary: params.actionSummary || "action",
    });

    const decision = VoiceApprovalDecisionSchema.parse(
      evaluateVoiceApprovalGuard(transcript, context),
    );

    if (decision.outcome === "kill_switch") {
      this.killSwitchTriggeredCount += 1;
      await this.onKillSwitch?.({
        transcript,
        normalizedTranscript,
        reason: decision.reason,
        timestamp: new Date().toISOString(),
      });
    }

    return decision;
  }

  /**
   * Convenience helper: transcribes audio through the attached `VoiceDriver` and
   * evaluates the resulting transcript under all §5.4 approval guards.
   */
  async evaluateAudio(
    input: VoiceAudioInput,
    params: EvaluateVoiceApprovalParams & { backend?: AsrBackend },
  ): Promise<{ transcript: string; decision: VoiceApprovalDecision }> {
    if (!this.voiceDriver?.transcribe) {
      throw new Error(
        "VoiceApprovalController.evaluateAudio requires a VoiceDriver with transcribe().",
      );
    }
    const asr = await this.voiceDriver.transcribe(input, {
      backend: params.backend,
    });
    const decision = await this.evaluateTranscript(asr.text, params);
    return { transcript: asr.text, decision };
  }
}

// ============================================================================
// ApprovalHandler Adapter for executor.ts (§5.4)
// ============================================================================

/**
 * Creates an `ApprovalHandler` compatible with `runBrowserAgentTask` (`executor.ts`)
 * that enforces §5.4 voice approval guards and delegates T3 (and unavailable/blocked
 * voice approvals) cleanly to `uiOrTelegramFallback`.
 */
export function createVoiceApprovalHandler(
  controller: VoiceApprovalController,
  uiOrTelegramFallback?: ApprovalHandler,
  options: VoiceApprovalHandlerOptions = {},
): ApprovalHandler {
  const fallbackOnVoiceUnavailable = options.fallbackOnVoiceUnavailable ?? true;

  const delegateToUiOrTelegram = async (
    request: ApprovalRequest,
    t3Strict: boolean,
  ): Promise<ApprovalResponse> => {
    if (!uiOrTelegramFallback) {
      return ApprovalResponseSchema.parse({
        approved: false,
        channel: "ui",
        reason: t3Strict
          ? "T3 action requires UI or Telegram approval — voice alone is never accepted (§5.4)."
          : "Voice approval unavailable and no UI/Telegram fallback handler configured (fail-closed).",
        respondedAt: new Date().toISOString(),
      });
    }

    const raw = await uiOrTelegramFallback(request);
    const parsed = ApprovalResponseSchema.parse(raw);

    // Defense-in-depth: never let a fallback return voice_ptt approval for T3!
    if (t3Strict && parsed.approved && parsed.channel === "voice_ptt") {
      return ApprovalResponseSchema.parse({
        approved: false,
        channel: "ui",
        reason:
          "Refused voice_ptt approval on T3 action — T3 requires UI or Telegram button confirmation (§5.4).",
        respondedAt: new Date().toISOString(),
      });
    }
    return parsed;
  };

  return async (request: ApprovalRequest): Promise<ApprovalResponse> => {
    const requiresT3 =
      request.tier === "T3" || request.widenEnvelopeTo?.maxTier === "T3";

    // §5.4 Rule 3: T3 NEVER accepts voice alone — route straight to UI or Telegram.
    if (requiresT3) {
      const t3Decision = VoiceApprovalDecisionSchema.parse(
        evaluateVoiceApprovalGuard("haan", {
          tier: "T3",
          pushToTalkActive: false,
          kartaAudioPlaying: controller.isKartaBrowserAudioPlaying(),
          actionSummary: request.summaryHinglish || request.reason,
        }),
      );
      options.onDecision?.(t3Decision, request);
      return delegateToUiOrTelegram(request, true);
    }

    // §5.4 Rule 2: While Karta's browser or apps are playing audio, voice approval is OFF.
    const playback = await controller.checkAudioPlaybackInterlock();
    if (playback.kartaAudioPlaying) {
      const audioDecision = VoiceApprovalDecisionSchema.parse({
        approved: false,
        outcome: "rejected_audio_playing",
        reason:
          "Voice approval is turned off while Karta's browser or apps are playing audio (§5.4).",
        messageHinglish:
          "Abhi browser ya app me audio chal raha hai — suraksha ke liye voice approval band hai. Kripya UI ya Telegram se approve karein.",
      });
      options.onDecision?.(audioDecision, request);
      if (fallbackOnVoiceUnavailable && uiOrTelegramFallback) {
        return delegateToUiOrTelegram(request, false);
      }
      return ApprovalResponseSchema.parse({
        approved: false,
        channel: "voice_ptt",
        reason: audioDecision.reason,
        respondedAt: new Date().toISOString(),
      });
    }

    if (!options.captureTranscript) {
      return delegateToUiOrTelegram(request, false);
    }

    const captured = await options.captureTranscript(request, controller);
    if (!captured) {
      return delegateToUiOrTelegram(request, false);
    }

    const decision = await controller.evaluateTranscript(captured.transcript, {
      tier: request.tier,
      actionSummary: request.summaryHinglish || request.reason,
      pushToTalkToken: captured.pushToTalkToken,
    });
    options.onDecision?.(decision, request);

    const respondedAt = new Date().toISOString();

    if (decision.outcome === "approved" && decision.approved) {
      return ApprovalResponseSchema.parse({
        approved: true,
        channel: "voice_ptt",
        reason: decision.reason,
        respondedAt,
        ...(request.widenEnvelopeTo
          ? { widenEnvelope: request.widenEnvelopeTo }
          : {}),
      });
    }

    // Explicit user denial or kill switch ALWAYS rejects immediately (never re-prompts to approve).
    if (decision.outcome === "denied" || decision.outcome === "kill_switch") {
      return ApprovalResponseSchema.parse({
        approved: false,
        channel: "voice_ptt",
        reason: decision.reason,
        respondedAt,
      });
    }

    // Rejected due to missing PTT, audio playing during capture, or ambiguous utterance -> fallback to UI/Telegram.
    if (fallbackOnVoiceUnavailable && uiOrTelegramFallback) {
      return delegateToUiOrTelegram(request, false);
    }

    return ApprovalResponseSchema.parse({
      approved: false,
      channel: "voice_ptt",
      reason: decision.reason,
      respondedAt,
    });
  };
}
