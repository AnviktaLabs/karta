import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  GatewayChannelSchema,
  GatewayMessageSchema,
  GatewaySessionSnapshotSchema,
  NativeHostRestartEventSchema,
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  type GatewayChannel,
  type GatewayMessage,
  type GatewaySessionSnapshot,
  type NativeHostRestartEvent,
} from "@anvikta-labs/karta-shared";

export interface PairingStatus {
  paired: boolean;
  channel: GatewayChannel;
  privacyNotice: string;
}

export const TELEGRAM_PRIVACY_NOTICE = TELEGRAM_PRIVACY_NOTICE_TEXT;

export const TAURI_PIPE_PRIVACY_NOTICE =
  "Tauri UI communicates strictly over a local named pipe locked to the current Windows user SID.";

export const HOST_CRASH_NOTICE_HINGLISH =
  "Desktop helper temporarily restart ho raha hai — Telegram aur browser chal rahe hain, koi message drop nahi hua.";

export const HOST_FAILED_NOTICE_HINGLISH =
  "Desktop helper restart nahi ho paaya — Telegram aur browser phir bhi active hain. Kripya PC par Karta host status check karein.";

export function formatHostRestartedNoticeHinglish(
  restartCount: number,
): string {
  return `Desktop helper fresh connection par wapas aa gaya hai (restart #${restartCount}). Aap agla desktop command bhej sakte hain.`;
}

export type GatewayHostEvent =
  | {
      type: "host_crashed";
      previousPipe: string | null;
      previousPid: number | null;
      exitCode?: number | null;
      reason: string;
      stderrTail?: string;
      timestamp?: string;
    }
  | {
      type: "host_restarted";
      event: NativeHostRestartEvent;
    }
  | {
      type: "host_ready";
      pipeName: string;
      pid: number;
      timestamp?: string;
    }
  | {
      type: "host_failed";
      reason: string;
      restartCount: number;
      timestamp?: string;
    };

export interface PairSessionOptions {
  sessionId?: string;
  userId: string;
  channel?: GatewayChannel;
  screenshotRepliesEnabled?: boolean;
}

export interface GatewayHealth {
  status: "ok" | "degraded";
  activeSessionCount: number;
  pairedSessionCount: number;
  telegramSessionCount: number;
  tauriSessionCount: number;
  totalInboundMessages: number;
  totalOutboundMessages: number;
  totalSystemNotices: number;
  totalDroppedMessages: number;
  nativeHostState: "unknown" | "ready" | "restarting" | "crashed" | "failed";
  nativeHostRestartCount: number;
  lastHostPipe: string | null;
  lastHostEventAt: string | null;
  hostEventsRecorded: number;
}

export interface GatewaySessionManagerOptions {
  /** Max messages retained in memory per session (default: 200). */
  maxHistoryPerSession?: number;
  /** Optional text redactor applied before storing/sending outbound & system messages. */
  redactText?: (text: string) => string;
  /** Optional outbound delivery hook (e.g. grammY sendMessage). */
  onDeliverMessage?: (message: GatewayMessage) => Promise<void> | void;
}

export interface NativeHostEventSource {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

interface InternalSession {
  sessionId: string;
  userId: string;
  channel: GatewayChannel;
  paired: boolean;
  connected: boolean;
  pairedAt: string;
  lastActivityAt: string;
  inboundCount: number;
  outboundCount: number;
  systemNoticeCount: number;
  droppedMessageCount: number;
  screenshotRepliesEnabled: boolean;
  privacyNotice: string;
  messages: GatewayMessage[];
}

function isRawNativeHostRestartEvent(
  input: GatewayHostEvent | NativeHostRestartEvent,
): input is NativeHostRestartEvent {
  return !("type" in input) && "newPipe" in input && "restartCount" in input;
}

/**
 * Event-driven session manager for paired Telegram and Tauri gateway sessions.
 *
 * By design (§1.2), session state and message loops are completely decoupled
 * from `karta-native-host.exe` lifecycle: a native host crash or restart NEVER
 * disconnects paired sessions and NEVER drops queued/in-flight messages; instead
 * active sessions receive a friendly Hinglish notice while staying connected.
 */
export class GatewaySessionManager extends EventEmitter {
  private readonly sessions = new Map<string, InternalSession>();
  private readonly maxHistoryPerSession: number;
  private readonly redactText?: (text: string) => string;
  private readonly onDeliverMessage?: (
    message: GatewayMessage,
  ) => Promise<void> | void;

  private nativeHostState: GatewayHealth["nativeHostState"] = "unknown";
  private nativeHostRestartCount = 0;
  private lastHostPipe: string | null = null;
  private lastHostEventAt: string | null = null;
  private hostEventsRecorded = 0;
  private readonly hostEventHistory: Array<{
    event: GatewayHostEvent;
    recordedAt: string;
  }> = [];

  constructor(options: GatewaySessionManagerOptions = {}) {
    super();
    this.maxHistoryPerSession = Math.max(
      10,
      options.maxHistoryPerSession ?? 200,
    );
    this.redactText = options.redactText;
    this.onDeliverMessage = options.onDeliverMessage;
  }

  /**
   * Pairs (or refreshes) an authorized Telegram or Tauri session.
   */
  pairSession(options: PairSessionOptions): GatewaySessionSnapshot {
    const channel = GatewayChannelSchema.parse(options.channel ?? "telegram");
    const userId = options.userId.trim();
    if (!userId) {
      throw new Error("pairSession requires a non-empty userId.");
    }
    const sessionId = (options.sessionId?.trim() || `${channel}:${userId}`);
    const now = new Date().toISOString();
    const privacyNotice =
      channel === "telegram"
        ? TELEGRAM_PRIVACY_NOTICE
        : TAURI_PIPE_PRIVACY_NOTICE;

    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.userId = userId;
      existing.channel = channel;
      existing.paired = true;
      existing.connected = true;
      existing.lastActivityAt = now;
      if (options.screenshotRepliesEnabled !== undefined) {
        existing.screenshotRepliesEnabled = options.screenshotRepliesEnabled;
      }
      const snapshot = this.toSnapshot(existing);
      this.emit("session_paired", snapshot);
      return snapshot;
    }

    const created: InternalSession = {
      sessionId,
      userId,
      channel,
      paired: true,
      connected: true,
      pairedAt: now,
      lastActivityAt: now,
      inboundCount: 0,
      outboundCount: 0,
      systemNoticeCount: 0,
      droppedMessageCount: 0,
      screenshotRepliesEnabled: options.screenshotRepliesEnabled ?? true,
      privacyNotice,
      messages: [],
    };

    this.sessions.set(sessionId, created);
    const snapshot = this.toSnapshot(created);
    this.emit("session_paired", snapshot);
    return snapshot;
  }

  /**
   * Unpairs and disconnects a session explicitly.
   */
  unpairSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.paired = false;
    session.connected = false;
    session.lastActivityAt = new Date().toISOString();
    this.emit("session_unpaired", sessionId);
    return true;
  }

  /**
   * Records an inbound user message on a paired session.
   * Refuses unpaired/unknown sessions per §5.5 ("only paired user IDs").
   */
  receiveMessage(
    sessionId: string,
    text: string,
    metadata?: Record<string, unknown>,
  ): GatewayMessage {
    const session = this.requirePairedSession(sessionId);
    const now = new Date().toISOString();
    const message = GatewayMessageSchema.parse({
      id: `msg_${randomUUID()}`,
      sessionId: session.sessionId,
      channel: session.channel,
      direction: "inbound",
      text,
      timestamp: now,
      redacted: true,
      metadata,
    });

    this.appendMessage(session, message);
    session.inboundCount += 1;
    session.lastActivityAt = now;
    this.emit("message_received", message);
    return message;
  }

  /**
   * Sends an outbound reply on a paired session.
   * Applies optional secret redaction before storing/delivering.
   */
  async sendReply(
    sessionId: string,
    text: string,
    metadata?: Record<string, unknown>,
  ): Promise<GatewayMessage> {
    const session = this.requirePairedSession(sessionId);
    const now = new Date().toISOString();
    const safeText = this.redactText ? this.redactText(text) : text;
    const message = GatewayMessageSchema.parse({
      id: `msg_${randomUUID()}`,
      sessionId: session.sessionId,
      channel: session.channel,
      direction: "outbound",
      text: safeText,
      timestamp: now,
      redacted: true,
      metadata,
    });

    if (this.onDeliverMessage) {
      try {
        await this.onDeliverMessage(message);
      } catch (error) {
        session.droppedMessageCount += 1;
        throw error;
      }
    }

    this.appendMessage(session, message);
    session.outboundCount += 1;
    session.lastActivityAt = now;
    this.emit("reply_sent", message);
    return message;
  }

  /**
   * Returns a point-in-time snapshot of a session.
   */
  getSession(sessionId: string): GatewaySessionSnapshot | undefined {
    const session = this.sessions.get(sessionId);
    return session ? this.toSnapshot(session) : undefined;
  }

  /**
   * Returns snapshots of all currently paired and connected sessions.
   */
  listActiveSessions(channel?: GatewayChannel): GatewaySessionSnapshot[] {
    const result: GatewaySessionSnapshot[] = [];
    for (const session of this.sessions.values()) {
      if (!session.paired || !session.connected) continue;
      if (channel && session.channel !== channel) continue;
      result.push(this.toSnapshot(session));
    }
    return result;
  }

  /**
   * Returns stored message history for a session.
   */
  getSessionMessages(sessionId: string): GatewayMessage[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    return session.messages.map((m) => ({ ...m }));
  }

  /**
   * Records a `karta-native-host` lifecycle event (crash, restart, ready, fail).
   *
   * NEVER disconnects or unpairs any active session and NEVER drops messages.
   * Broadcasts a friendly Hinglish system notice to all active paired sessions
   * on crash / restart / failure so the user stays informed.
   */
  recordHostEvent(
    rawEvent: GatewayHostEvent | NativeHostRestartEvent,
  ): GatewayMessage[] {
    const event: GatewayHostEvent = isRawNativeHostRestartEvent(rawEvent)
      ? {
          type: "host_restarted",
          event: NativeHostRestartEventSchema.parse(rawEvent),
        }
      : rawEvent;

    const now = new Date().toISOString();
    this.hostEventsRecorded += 1;
    this.lastHostEventAt = now;
    this.hostEventHistory.push({ event, recordedAt: now });
    if (this.hostEventHistory.length > 100) {
      this.hostEventHistory.splice(0, this.hostEventHistory.length - 100);
    }

    let noticeText: string | undefined;
    let noticeMeta: Record<string, unknown> | undefined;

    switch (event.type) {
      case "host_crashed":
        this.nativeHostState = "restarting";
        noticeText = HOST_CRASH_NOTICE_HINGLISH;
        noticeMeta = {
          hostEvent: event.type,
          previousPipe: event.previousPipe,
          previousPid: event.previousPid,
          exitCode: event.exitCode ?? null,
          reason: event.reason,
        };
        break;
      case "host_restarted": {
        const parsed = NativeHostRestartEventSchema.parse(event.event);
        this.nativeHostState = "ready";
        this.nativeHostRestartCount = Math.max(
          this.nativeHostRestartCount + 1,
          parsed.restartCount,
        );
        this.lastHostPipe = parsed.newPipe;
        noticeText = formatHostRestartedNoticeHinglish(parsed.restartCount);
        noticeMeta = {
          hostEvent: event.type,
          previousPipe: parsed.previousPipe,
          newPipe: parsed.newPipe,
          previousPid: parsed.previousPid,
          newPid: parsed.newPid,
          restartCount: parsed.restartCount,
          reason: parsed.reason,
        };
        break;
      }
      case "host_ready":
        this.nativeHostState = "ready";
        this.lastHostPipe = event.pipeName;
        break;
      case "host_failed":
        this.nativeHostState = "failed";
        this.nativeHostRestartCount = Math.max(
          this.nativeHostRestartCount,
          event.restartCount,
        );
        noticeText = HOST_FAILED_NOTICE_HINGLISH;
        noticeMeta = {
          hostEvent: event.type,
          reason: event.reason,
          restartCount: event.restartCount,
        };
        break;
    }

    this.emit("host_event", event);

    const emittedNotices: GatewayMessage[] = [];
    if (noticeText) {
      const safeNotice = this.redactText
        ? this.redactText(noticeText)
        : noticeText;
      for (const session of this.sessions.values()) {
        if (!session.paired || !session.connected) continue;
        const notice = GatewayMessageSchema.parse({
          id: `sys_${randomUUID()}`,
          sessionId: session.sessionId,
          channel: session.channel,
          direction: "system",
          text: safeNotice,
          timestamp: now,
          redacted: true,
          metadata: noticeMeta,
        });
        this.appendMessage(session, notice);
        session.systemNoticeCount += 1;
        session.lastActivityAt = now;
        emittedNotices.push(notice);
        this.emit("system_notice", notice);
        if (this.onDeliverMessage) {
          void Promise.resolve(this.onDeliverMessage(notice)).catch(() => {
            // System notices must never destabilize the session loop.
          });
        }
      }
    }

    return emittedNotices;
  }

  /**
   * Attaches a `NativeHostClient`-compatible EventEmitter so host lifecycle
   * events automatically flow into `recordHostEvent()` without coupling the
   * session loop to the host process. Returns a detach function.
   */
  attachNativeHostEvents(hostEvents: NativeHostEventSource): () => void {
    const onCrashed = (payload: {
      previousPipe?: string | null;
      previousPid?: number | null;
      exitCode?: number | null;
      reason?: string;
      stderrTail?: string;
    }) => {
      this.recordHostEvent({
        type: "host_crashed",
        previousPipe: payload.previousPipe ?? null,
        previousPid: payload.previousPid ?? null,
        exitCode: payload.exitCode ?? null,
        reason: payload.reason ?? "Native host exited unexpectedly",
        stderrTail: payload.stderrTail,
      });
    };

    const onRestarted = (event: NativeHostRestartEvent) => {
      this.recordHostEvent({ type: "host_restarted", event });
    };

    const onReady = (payload: { pipeName: string; pid: number }) => {
      this.recordHostEvent({
        type: "host_ready",
        pipeName: payload.pipeName,
        pid: payload.pid,
      });
    };

    const onFailed = (payload: { reason: string; restartCount: number }) => {
      this.recordHostEvent({
        type: "host_failed",
        reason: payload.reason,
        restartCount: payload.restartCount,
      });
    };

    hostEvents.on("host_crashed", onCrashed);
    hostEvents.on("host_restarted", onRestarted);
    hostEvents.on("host_ready", onReady);
    hostEvents.on("host_failed", onFailed);

    return () => {
      const unbind =
        hostEvents.off?.bind(hostEvents) ??
        hostEvents.removeListener?.bind(hostEvents);
      if (!unbind) return;
      unbind("host_crashed", onCrashed);
      unbind("host_restarted", onRestarted);
      unbind("host_ready", onReady);
      unbind("host_failed", onFailed);
    };
  }

  /**
   * Returns overall gateway health, session counters, and last native-host status.
   */
  getHealth(): GatewayHealth {
    let activeSessionCount = 0;
    let pairedSessionCount = 0;
    let telegramSessionCount = 0;
    let tauriSessionCount = 0;
    let totalInboundMessages = 0;
    let totalOutboundMessages = 0;
    let totalSystemNotices = 0;
    let totalDroppedMessages = 0;

    for (const session of this.sessions.values()) {
      if (session.paired) pairedSessionCount += 1;
      if (session.paired && session.connected) {
        activeSessionCount += 1;
        if (session.channel === "telegram") telegramSessionCount += 1;
        if (session.channel === "tauri-pipe") tauriSessionCount += 1;
      }
      totalInboundMessages += session.inboundCount;
      totalOutboundMessages += session.outboundCount;
      totalSystemNotices += session.systemNoticeCount;
      totalDroppedMessages += session.droppedMessageCount;
    }

    return {
      status: this.nativeHostState === "failed" ? "degraded" : "ok",
      activeSessionCount,
      pairedSessionCount,
      telegramSessionCount,
      tauriSessionCount,
      totalInboundMessages,
      totalOutboundMessages,
      totalSystemNotices,
      totalDroppedMessages,
      nativeHostState: this.nativeHostState,
      nativeHostRestartCount: this.nativeHostRestartCount,
      lastHostPipe: this.lastHostPipe,
      lastHostEventAt: this.lastHostEventAt,
      hostEventsRecorded: this.hostEventsRecorded,
    };
  }

  private requirePairedSession(sessionId: string): InternalSession {
    const session = this.sessions.get(sessionId);
    if (!session || !session.paired) {
      throw new Error(
        `Session "${sessionId}" is not paired. Only paired user sessions may exchange messages.`,
      );
    }
    if (!session.connected) {
      throw new Error(`Session "${sessionId}" is disconnected.`);
    }
    return session;
  }

  private appendMessage(
    session: InternalSession,
    message: GatewayMessage,
  ): void {
    session.messages.push(message);
    if (session.messages.length > this.maxHistoryPerSession) {
      session.messages.splice(
        0,
        session.messages.length - this.maxHistoryPerSession,
      );
    }
  }

  private toSnapshot(session: InternalSession): GatewaySessionSnapshot {
    return GatewaySessionSnapshotSchema.parse({
      sessionId: session.sessionId,
      userId: session.userId,
      channel: session.channel,
      paired: session.paired,
      connected: session.connected,
      pairedAt: session.pairedAt,
      lastActivityAt: session.lastActivityAt,
      inboundCount: session.inboundCount,
      outboundCount: session.outboundCount,
      systemNoticeCount: session.systemNoticeCount,
      droppedMessageCount: session.droppedMessageCount,
      screenshotRepliesEnabled: session.screenshotRepliesEnabled,
      privacyNotice: session.privacyNotice,
      recentMessages: session.messages.slice(-20).map((m) => ({ ...m })),
    });
  }
}
