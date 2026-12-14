import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  GatewaySessionManager,
  HOST_CRASH_NOTICE_HINGLISH,
  TELEGRAM_PRIVACY_NOTICE,
  formatHostRestartedNoticeHinglish,
} from "./index.js";

describe("GatewaySessionManager", () => {
  it("pairs Telegram and Tauri sessions, enforces paired-only messaging, and tracks counts", async () => {
    const manager = new GatewaySessionManager();

    const tg = manager.pairSession({
      userId: "tg-user-101",
      channel: "telegram",
    });
    const tauri = manager.pairSession({
      userId: "local-desktop",
      channel: "tauri-pipe",
    });

    expect(tg.paired).toBe(true);
    expect(tg.connected).toBe(true);
    expect(tg.privacyNotice).toBe(TELEGRAM_PRIVACY_NOTICE);
    expect(tauri.channel).toBe("tauri-pipe");

    expect(() => manager.receiveMessage("telegram:unpaired", "hello")).toThrow(
      /not paired/i,
    );

    const inbound = manager.receiveMessage(
      tg.sessionId,
      "Kal subah Delhi se Jaipur ki train dekho",
    );
    expect(inbound.direction).toBe("inbound");
    expect(inbound.sessionId).toBe(tg.sessionId);

    const outbound = await manager.sendReply(
      tg.sessionId,
      "3 trains mili — Shatabdi 6:05 AM.",
    );
    expect(outbound.direction).toBe("outbound");

    const updated = manager.getSession(tg.sessionId);
    expect(updated?.inboundCount).toBe(1);
    expect(updated?.outboundCount).toBe(1);
    expect(updated?.droppedMessageCount).toBe(0);
    expect(manager.listActiveSessions()).toHaveLength(2);
    expect(manager.listActiveSessions("telegram")).toHaveLength(1);
  });

  it("keeps Telegram sessions paired, connected, and 0-drop across native host crash and restart", async () => {
    const delivered: string[] = [];
    const manager = new GatewaySessionManager({
      onDeliverMessage: (msg) => {
        delivered.push(`${msg.direction}:${msg.text}`);
      },
    });

    const tg = manager.pairSession({
      sessionId: "tg-main",
      userId: "user-42",
      channel: "telegram",
    });

    // Messages before crash
    manager.receiveMessage(tg.sessionId, "Notepad kholo");
    await manager.sendReply(tg.sessionId, "Notepad khol raha hoon.");

    // Simulate native host crash + automatic watchdog restart on a fresh pipe
    const crashNotices = manager.recordHostEvent({
      type: "host_crashed",
      previousPipe: "\\\\.\\pipe\\karta-host-old-uuid",
      previousPid: 4001,
      exitCode: 139,
      reason: "Simulated native COM crash",
    });

    expect(crashNotices).toHaveLength(1);
    expect(crashNotices[0]?.text).toBe(HOST_CRASH_NOTICE_HINGLISH);

    // Mid-restart message MUST still be accepted cleanly without dropping!
    manager.receiveMessage(tg.sessionId, "Browser tab check karo");
    await manager.sendReply(tg.sessionId, "Browser tab abhi bhi active hai.");

    const restartNotices = manager.recordHostEvent({
      previousPipe: "\\\\.\\pipe\\karta-host-old-uuid",
      newPipe: "\\\\.\\pipe\\karta-host-new-uuid",
      previousPid: 4001,
      newPid: 4099,
      restartCount: 1,
      reason: "Watchdog respawned host on fresh pipe",
      exitCode: 139,
      timestamp: new Date().toISOString(),
    });

    expect(restartNotices).toHaveLength(1);
    expect(restartNotices[0]?.text).toBe(formatHostRestartedNoticeHinglish(1));

    // Messages after restart continue uninterrupted
    manager.receiveMessage(tg.sessionId, "Ab desktop note save karo");
    await manager.sendReply(tg.sessionId, "Desktop note save ho gaya.");

    const snapshot = manager.getSession(tg.sessionId);
    expect(snapshot).toBeDefined();
    expect(snapshot?.paired).toBe(true);
    expect(snapshot?.connected).toBe(true);
    expect(snapshot?.inboundCount).toBe(3);
    expect(snapshot?.outboundCount).toBe(3);
    expect(snapshot?.systemNoticeCount).toBe(2);
    expect(snapshot?.droppedMessageCount).toBe(0);

    const health = manager.getHealth();
    expect(health.status).toBe("ok");
    expect(health.activeSessionCount).toBe(1);
    expect(health.totalInboundMessages).toBe(3);
    expect(health.totalOutboundMessages).toBe(3);
    expect(health.totalSystemNotices).toBe(2);
    expect(health.totalDroppedMessages).toBe(0);
    expect(health.nativeHostState).toBe("ready");
    expect(health.nativeHostRestartCount).toBe(1);
    expect(health.lastHostPipe).toBe("\\\\.\\pipe\\karta-host-new-uuid");
    expect(delivered.length).toBe(5); // 3 outbound + 2 system notices
  });

  it("wires directly to a NativeHostClient-compatible EventEmitter and redacts outbound replies", async () => {
    const fakeHost = new EventEmitter();
    const manager = new GatewaySessionManager({
      redactText: (text) => text.replace(/TOP_SECRET_999/g, "[vault:canary]"),
    });

    const tg = manager.pairSession({ userId: "u-99", channel: "telegram" });
    const detach = manager.attachNativeHostEvents(fakeHost);

    fakeHost.emit("host_ready", {
      pipeName: "\\\\.\\pipe\\karta-host-pipe-1",
      pid: 1001,
    });
    expect(manager.getHealth().nativeHostState).toBe("ready");

    fakeHost.emit("host_crashed", {
      previousPipe: "\\\\.\\pipe\\karta-host-pipe-1",
      previousPid: 1001,
      exitCode: -1073741819,
      reason: "Access violation",
    });
    expect(manager.getHealth().nativeHostState).toBe("restarting");

    fakeHost.emit("host_restarted", {
      previousPipe: "\\\\.\\pipe\\karta-host-pipe-1",
      newPipe: "\\\\.\\pipe\\karta-host-pipe-2",
      previousPid: 1001,
      newPid: 1002,
      restartCount: 1,
      reason: "Watchdog recovery",
      timestamp: new Date().toISOString(),
    });
    expect(manager.getHealth().nativeHostState).toBe("ready");
    expect(manager.getHealth().lastHostPipe).toBe(
      "\\\\.\\pipe\\karta-host-pipe-2",
    );

    const reply = await manager.sendReply(
      tg.sessionId,
      "Value was TOP_SECRET_999",
    );
    expect(reply.text).toBe("Value was [vault:canary]");
    expect(reply.text).not.toContain("TOP_SECRET_999");

    detach();
    fakeHost.emit("host_failed", { reason: "detached", restartCount: 99 });
    expect(manager.getHealth().nativeHostState).toBe("ready");
  });
});
