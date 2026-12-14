import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ApprovalRespondParamsSchema,
  CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  DESKTOP_RPC_ERROR_CODES,
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  UPGRADE_TIP_COPY,
  buildCorePipeName,
  buildStopEventName,
  type CoreEventPayload,
  type HardwareTierReport,
  type TaskSchedulerStatus,
} from "@anvikta-labs/karta-shared";
import { MemoryKeyStore } from "@anvikta-labs/karta-brain";
import {
  createStopEvent,
  getCurrentUserSid,
  isProcessAlive,
  resolveNativeAddonPath,
  signalStopEvent,
  terminateProcessByPid,
  verifyPipeDaclCurrentUserOnly,
  verifyStopEventDacl,
  waitForProcessExit,
} from "@anvikta-labs/karta-drivers";
import { runCli } from "./cli.js";
import { CoreDaemon, CorePipeRpcClient } from "./core-daemon.js";
import { CoreKillSwitch, executeTwoStageKillSwitch } from "./kill-switch.js";
import { UpgradeTipManager } from "./upgrade-tip.js";

const tempDirs: string[] = [];
const activeDaemons: CoreDaemon[] = [];
const activeClients: CorePipeRpcClient[] = [];
const activeKillSwitches: CoreKillSwitch[] = [];
const spawnedPids: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(async () => {
  while (activeClients.length > 0) {
    activeClients.pop()?.close();
  }
  while (activeDaemons.length > 0) {
    await activeDaemons.pop()?.stop("test_cleanup");
  }
  while (activeKillSwitches.length > 0) {
    activeKillSwitches.pop()?.dispose();
  }
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!;
    try {
      if (isProcessAlive(pid)) {
        terminateProcessByPid(pid, 1);
      }
    } catch {
      // Already exited.
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

describe("Weeks 10-11 Shared IPC Contracts & Naming", () => {
  it("builds strict pipe & stop-event names and rejects traversal", () => {
    expect(buildCorePipeName()).toBe("\\\\.\\pipe\\karta-core-default");
    expect(buildCorePipeName("sess_1")).toBe("\\\\.\\pipe\\karta-core-sess_1");
    expect(buildStopEventName()).toBe("Local\\karta-stop-default");
    expect(buildStopEventName("sess_1")).toBe("Local\\karta-stop-sess_1");

    expect(() => buildCorePipeName("../evil")).toThrow();
    expect(() => buildStopEventName("Global\\bad")).toThrow();
  });

  it("enforces §5.4 T3 voice refusal at schema level and preserves exact §2.3/§5.1/§5.5 copy", () => {
    const bad = ApprovalRespondParamsSchema.safeParse({
      approvalId: "apr_1",
      approved: true,
      channel: "voice",
      tier: "T3",
    });
    expect(bad.success).toBe(false);

    const okT3Ui = ApprovalRespondParamsSchema.safeParse({
      approvalId: "apr_1",
      approved: true,
      channel: "tauri",
      tier: "T3",
      freshConfirmation: true,
    });
    expect(okT3Ui.success).toBe(true);

    expect(UPGRADE_TIP_COPY).toBe(
      "Task complete ✅ using your local model. Adding a frontier model (Gemini, DeepSeek, OpenAI…) gives better results on complex tasks. `karta keys set <provider>`",
    );
    expect(CAPTCHA_HANDOVER_MESSAGE_HINGLISH).toBe(
      "Is page par CAPTCHA hai — PC par aap khud bharein, phir 'continue' bhejein.",
    );
    expect(TELEGRAM_PRIVACY_NOTICE_TEXT).toContain("Telegram is not local");
  });
});

describe("Rust Native Stop Event & Kill Switch (§1.3, §5.5)", () => {
  it("creates a current-user-SID-protected named stop event and signals it", () => {
    const eventName = buildStopEventName(`ut-${crypto.randomUUID().slice(0, 8)}`);
    const ev = createStopEvent(eventName);
    try {
      const sid = getCurrentUserSid();
      const dacl = verifyStopEventDacl(eventName);
      expect(dacl.currentUserOnly).toBe(true);
      expect(dacl.daclProtected).toBe(true);
      expect(dacl.allowedSids).toEqual([sid]);

      expect(ev.wait(0)).toBe(false);
      signalStopEvent(eventName);
      expect(ev.wait(100)).toBe(true);

      // Manual-reset remains signaled until reset()
      expect(ev.wait(0)).toBe(true);
      ev.reset();
      expect(ev.wait(0)).toBe(false);
    } finally {
      ev.close();
    }
  });

  it("gracefully cancels tasks and leaves 0 orphan child processes on named stop event", async () => {
    const eventName = buildStopEventName(`ks-${crypto.randomUUID().slice(0, 8)}`);
    let cleanupRan = false;
    let shutdownNotified = false;

    const ks = new CoreKillSwitch({
      stopEventName: eventName,
      pollIntervalMs: 15,
      onShutdownRequested: () => {
        shutdownNotified = true;
      },
    });
    activeKillSwitches.push(ks);

    // Spawn a real sleeping child process and assign it to Core's owned JobObject.
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore", windowsHide: true },
    );
    expect(child.pid).toBeGreaterThan(0);
    const childPid = child.pid!;
    spawnedPids.push(childPid);

    expect(ks.assignChildPid(childPid, "mock-llama-server")).toBe(true);
    expect(isProcessAlive(childPid)).toBe(true);

    const abortController = new AbortController();
    ks.registerAbortController("task-live", abortController);
    ks.registerResourceCleanup("test-resource", async () => {
      cleanupRan = true;
    });

    const dacl = ks.verifyStopEventDacl();
    expect(dacl?.currentUserOnly).toBe(true);
    expect(dacl?.daclProtected).toBe(true);

    ks.startWatching();
    const t0 = Date.now();
    signalStopEvent(eventName);

    await waitUntil(() => shutdownNotified, 2_000);
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(cleanupRan).toBe(true);
    expect(abortController.signal.aborted).toBe(true);
    expect(waitForProcessExit(childPid, 1_500)).toBe(true);
    expect(isProcessAlive(childPid)).toBe(false);
    expect(ks.getLivingTrackedPids()).toEqual([]);
  });

  it("handles voice kill-switch phrases and ignores non-stop phrases", async () => {
    const eventName = buildStopEventName(`voice-${crypto.randomUUID().slice(0, 8)}`);
    const ks = new CoreKillSwitch({ stopEventName: eventName });
    activeKillSwitches.push(ks);

    expect(await ks.triggerFromVoicePhrase("Delhi se Jaipur train dekho")).toBeNull();

    const ac = new AbortController();
    ks.registerAbortController("voice-task", ac);
    const res = await ks.triggerFromVoicePhrase("ruko");
    expect(res).not.toBeNull();
    expect(res?.source).toBe("voice");
    expect(res?.cancelledTasks).toBe(1);
    expect(ac.signal.aborted).toBe(true);
    // Re-armed because shutdownDaemon defaulted to false
    expect(ks.isArmed).toBe(true);
    expect(ks.hasJobObject).toBe(true);
  });

  it("executes 2-stage hard-kill fallback and kills Core + JobObject grandchild with 0 orphans", async () => {
    const addonPath = resolveNativeAddonPath();
    const eventName = buildStopEventName(`hard-${crypto.randomUUID().slice(0, 8)}`);
    const stateDir = makeTempDir("karta-hardkill-");
    const pidFile = path.join(stateDir, "grandchild.pid");

    // Simulate a wedged Core process that owns a JobObject containing a grandchild
    // (like llama-server) and ignores the named stop event.
    const workerScript = `
      const fs = require("node:fs");
      const { spawn } = require("node:child_process");
      const addon = require(${JSON.stringify(addonPath)});
      const job = new addon.JobObjectHandle();
      const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
      job.assignPid(grand.pid);
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid), "utf8");
      setInterval(() => {}, 1000);
    `;

    const parent = spawn(process.execPath, ["-e", workerScript], {
      stdio: "ignore",
      windowsHide: true,
    });
    const parentPid = parent.pid!;
    spawnedPids.push(parentPid);

    await waitUntil(() => fs.existsSync(pidFile), 4_000);
    const grandchildPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    spawnedPids.push(grandchildPid);

    expect(isProcessAlive(parentPid)).toBe(true);
    expect(isProcessAlive(grandchildPid)).toBe(true);

    // Stage 1 signals stop event (ignored by wedged parent), Stage 2 hard-kills parent
    // after timeout -> OS closes parent's JobObject handle -> grandchild dies immediately!
    const result = executeTwoStageKillSwitch({
      stopEventName: eventName,
      targetPid: parentPid,
      gracefulTimeoutMs: 250,
    });

    expect(result.gracefulExited).toBe(false);
    expect(result.hardKilled).toBe(true);
    expect(result.processAliveAfter).toBe(false);
    expect(waitForProcessExit(grandchildPid, 2_000)).toBe(true);
    expect(isProcessAlive(grandchildPid)).toBe(false);
  });
});

describe("UpgradeTipManager (§2.3)", () => {
  it("shows exact §2.3 copy once on first local completion, persists dismiss, and hides when cloud keys exist", () => {
    const stateDir = makeTempDir("karta-tip-");
    let hasCloud = false;
    const mgr = new UpgradeTipManager({
      stateDir,
      hasCloudKeys: () => hasCloud,
    });

    expect(mgr.getStatus().visible).toBe(false);

    // First local completion triggers the one-time tip
    const first = mgr.recordLocalTaskCompletion({ localOnly: true });
    expect(first.shouldShow).toBe(true);
    expect(first.tip).toBe(UPGRADE_TIP_COPY);
    expect(first.status.visible).toBe(true);
    expect(first.status.reason).toBe("first_local_completion");

    // Second normal local completion does NOT re-trigger
    const second = mgr.recordLocalTaskCompletion({ localOnly: true });
    expect(second.shouldShow).toBe(false);

    // Local planner struggling re-surfaces if not yet dismissed
    const struggled = mgr.recordLocalTaskCompletion({
      localOnly: true,
      struggled: true,
    });
    expect(struggled.shouldShow).toBe(true);
    expect(struggled.status.reason).toBe("local_planner_struggled");

    // Cloud key configured hides the tip
    hasCloud = true;
    expect(mgr.getStatus().visible).toBe(false);
    hasCloud = false;
    expect(mgr.getStatus().visible).toBe(true);

    // Dismiss persists cleanly across reloads
    const dismissed = mgr.dismiss();
    expect(dismissed.dismissed).toBe(true);
    expect(dismissed.visible).toBe(false);

    const reloaded = new UpgradeTipManager({
      stateDir,
      hasCloudKeys: () => false,
    });
    expect(reloaded.getStatus().dismissed).toBe(true);
    expect(reloaded.getStatus().visible).toBe(false);
    expect(
      reloaded.recordLocalTaskCompletion({ localOnly: true, struggled: true })
        .shouldShow,
    ).toBe(false);
  });
});

describe("CoreDaemon Live Named-Pipe JSON-RPC 2.0 Server (§1.1–1.3, §2.2–2.5, §5.1–5.5)", () => {
  it("enforces current-user SID DACL on live pipe and serves all 32 RPC methods + events", async () => {
    const id = `it-${crypto.randomUUID().slice(0, 8)}`;
    const stateDir = makeTempDir("karta-daemon-");
    const keyStore = new MemoryKeyStore();
    let desktopLocked = false;

    const fakeTierReport: HardwareTierReport = {
      detectedTier: "lite",
      effectiveTier: "lite",
      overridden: false,
      totalRamBytes: 8 * 1024 ** 3,
      freeRamBytes: 4 * 1024 ** 3,
      totalRamGb: 8,
      freeRamGb: 4,
      cpuCores: 4,
      gpu: { detected: false, backend: "none" },
      recommendedCtxSize: 8192,
      recommendedBrain: {
        fast: "local:lfm3-1.7b",
        planner: "local:lfm3-1.7b",
        vision: "ask-user",
      },
      ramBudget: {
        osIdleGb: "2.5–3.5 GB",
        edgeGb: "0.8–1.5 GB",
        nodeCoreGb: "0.15–0.4 GB",
        modelsPeakGb: "1.5–2.5 GB",
        unloadIdleSeconds: 120,
        closeWebViewOnTrayMinimize: true,
      },
      notes: ["Lite 8 GB CPU-only profile"],
      detectedAt: new Date().toISOString(),
    };

    const fakeServiceStatus: TaskSchedulerStatus = {
      taskName: "KartaCore",
      registered: true,
      state: "Ready",
      logonTrigger: true,
      interactiveTokenOnly: true,
      session0Safe: true,
      nextRunTime: null,
      lastRunTime: null,
      lastTaskResult: 0,
      command: "node.exe core.mjs daemon",
      error: null,
    };

    const daemon = new CoreDaemon({
      instanceId: id,
      stateDir,
      keyStore,
      env: {},
      desktopLockedProvider: () => desktopLocked,
      tierDetector: (override) => ({
        ...fakeTierReport,
        effectiveTier: override && override !== "auto" ? override : "lite",
        overridden: Boolean(override && override !== "auto"),
      }),
      serviceStatusProvider: (taskName) => ({
        ...fakeServiceStatus,
        taskName: taskName ?? "KartaCore",
      }),
    });
    activeDaemons.push(daemon);

    await daemon.start();

    const sid = getCurrentUserSid();
    const pipeDacl = verifyPipeDaclCurrentUserOnly(daemon.pipeName);
    expect(pipeDacl.currentUserOnly).toBe(true);
    expect(pipeDacl.daclProtected).toBe(true);
    expect(pipeDacl.allowedSids).toEqual([sid]);

    const client = new CorePipeRpcClient(daemon.pipeName);
    activeClients.push(client);
    const receivedEvents: CoreEventPayload[] = [];
    client.on("event", (ev: CoreEventPayload) => receivedEvents.push(ev));
    await client.connect();

    // core.ping & core.status
    const ping = await client.call("core.ping", {});
    expect(ping.pong).toBe(true);
    expect(ping.pid).toBe(process.pid);

    const status = await client.call("core.status", {});
    expect(status.pipeName).toBe(daemon.pipeName);
    expect(status.stopEventName).toBe(daemon.stopEventName);
    expect(status.pipeDaclCurrentUserOnly).toBe(true);
    expect(status.localOnlyMode).toBe(true);
    expect(status.configuredCloudProviders).toEqual([]);

    // tier.detect & service.status
    const tier = await client.call("tier.detect", {});
    expect(tier.effectiveTier).toBe("lite");
    expect(tier.recommendedCtxSize).toBe(8192);

    const svc = await client.call("service.status", {});
    expect(svc.logonTrigger).toBe(true);
    expect(svc.interactiveTokenOnly).toBe(true);
    expect(svc.session0Safe).toBe(true);

    // keys.list / keys.set / keys.delete (NEVER returns raw API key or writes plaintext on disk)
    const rawSecret = "AIzaSyTEST_CANARY_KEY_99887766";
    const keysBefore = await client.call("keys.list", {});
    expect(keysBefore.localOnlyMode).toBe(true);
    expect(keysBefore.keys.every((k) => !k.configured)).toBe(true);

    const setKeyRes = await client.call("keys.set", {
      provider: "google",
      apiKey: rawSecret,
    });
    expect(setKeyRes.configured).toBe(true);
    expect(setKeyRes.localOnlyMode).toBe(false);
    expect(setKeyRes.maskedPreview).not.toContain(rawSecret);

    const keysAfter = await client.call("keys.list", {});
    expect(keysAfter.localOnlyMode).toBe(false);
    expect(JSON.stringify(keysAfter)).not.toContain(rawSecret);
    const googleMeta = keysAfter.keys.find((k) => k.provider === "google");
    expect(googleMeta?.configured).toBe(true);
    expect(googleMeta?.source).toBe("vault");

    const delKeyRes = await client.call("keys.delete", { provider: "google" });
    expect(delKeyRes.deleted).toBe(true);
    expect(delKeyRes.localOnlyMode).toBe(true);

    // Storing a Telegram bot token in Vault keeps localOnlyMode = true (not a cloud LLM key)
    const setTgToken = await client.call("keys.set", {
      provider: "telegram_bot_token",
      apiKey: "123456789:TEST_TELEGRAM_BOT_CANARY_TOKEN",
    });
    expect(setTgToken.localOnlyMode).toBe(true);
    const tgConfiguredStatus = await client.call("telegram.status", {});
    expect(tgConfiguredStatus.configured).toBe(true);

    // brain.get_config & brain.set_role
    const brainCfg = await client.call("brain.get_config", {});
    expect(brainCfg.localOnlyMode).toBe(true);
    expect(brainCfg.brain.fast).toBe("local:lfm3-1.7b");

    await expect(
      client.call("brain.set_role", {
        role: "fast",
        model: "google:gemini-3.8-flash",
      }),
    ).rejects.toThrow(/always local/i);

    const visionAskUser = await client.call("brain.set_role", {
      role: "vision",
      model: "ask-user",
    });
    expect(visionAskUser.brain.vision).toBe("ask-user");

    // cost_guard.get & cost_guard.set
    const cgSet = await client.call("cost_guard.set", {
      enabled: true,
      daily_token_cap: 250_000,
      daily_inr_cap: 120,
    });
    expect(cgSet.costGuard.enabled).toBe(true);
    expect(cgSet.costGuard.daily_inr_cap).toBe(120);
    const cgGet = await client.call("cost_guard.get", {});
    expect(cgGet.costGuard.daily_token_cap).toBe(250_000);

    // models.catalog, one-time license gate, and ZERO gate for user on-disk GGUFs
    const catalog1 = await client.call("models.catalog", {});
    const lfm = catalog1.models.find((m) => m.id === "lfm3-1.7b")!;
    const gemma = catalog1.models.find((m) => m.id === "gemma-4-e2b")!;
    expect(lfm.requiresDownloadAcceptance).toBe(true);
    expect(lfm.downloadReady).toBe(false);
    expect(gemma.isOsiOpenSource).toBe(true);
    expect(gemma.downloadReady).toBe(true);
    expect(() => daemon.assertModelDownloadAllowed("lfm3-1.7b")).toThrow(
      /one-time acceptance/i,
    );

    const accepted = await client.call("models.accept_license", {
      modelId: "lfm3-1.7b",
      accepted: true,
    });
    expect(accepted.model.licenseAccepted).toBe(true);
    expect(accepted.model.downloadReady).toBe(true);
    expect(() => daemon.assertModelDownloadAllowed("lfm3-1.7b")).not.toThrow();

    const dummyGguf = path.join(stateDir, "MyCustomModel-Q4_K_M.gguf");
    fs.writeFileSync(dummyGguf, Buffer.from("GGUF\x03\x00\x00\x00"));
    const selected = await client.call("models.select_local_gguf", {
      filePath: dummyGguf,
      role: "planner",
    });
    expect(selected.selection.licenseGateBypassed).toBe(true);
    expect(selected.updatedBrain.planner).toBe("local:mycustommodel-q4_k_m");

    const dlStatus = await client.call("models.download_status", {
      modelId: "lfm3-1.7b",
    });
    expect(dlStatus.downloads[0]?.state).toBe("idle");

    // telegram.status / pair_start / set_screenshots / unpair
    const tgPair = await client.call("telegram.pair_start", {
      botUsername: "KartaTestBot",
    });
    expect(tgPair.pairing.deepLink).toMatch(/^https:\/\/t\.me\/KartaTestBot\?start=pair_[0-9a-f]{32}$/);
    expect(tgPair.pairing.qrSvg).toContain("<svg");
    expect(tgPair.privacyNotice).toBe(TELEGRAM_PRIVACY_NOTICE_TEXT);

    // Wrong pairing token is rejected (constant-time compare)
    expect(() =>
      daemon.completeLocalTelegramPairing("wrong-token-value", {
        telegramUserId: "999999",
        chatId: "999999",
      }),
    ).toThrow(/invalid or expired/i);

    daemon.completeLocalTelegramPairing(tgPair.pairing.token, {
      telegramUserId: "424242",
      chatId: "424242",
      label: "User Phone",
    });
    const tgShotsOff = await client.call("telegram.set_screenshots", {
      enabled: false,
    });
    expect(tgShotsOff.screenshotRepliesEnabled).toBe(false);
    const tgStatus = await client.call("telegram.status", {});
    expect(tgStatus.pairedDevices.length).toBe(1);
    expect(tgStatus.screenshotRepliesEnabled).toBe(false);
    const tgUnpair = await client.call("telegram.unpair", {
      telegramUserId: "424242",
    });
    expect(tgUnpair.unpaired).toBe(true);

    // task.submit + live task_step & upgrade_tip_available events + audit log
    const submitted = await client.call("task.submit", {
      command: "Delhi se Jaipur ki train dekho",
      source: "tauri",
    });
    const taskId = submitted.task.taskId;

    await waitUntil(async () => {
      const got = await client.call("task.get", { taskId });
      return got.task?.status === "completed";
    }, 3_000);

    const detail = await client.call("task.get", { taskId });
    expect(detail.task?.status).toBe("completed");
    expect(detail.task?.upgradeTip).toBe(UPGRADE_TIP_COPY);

    const taskList = await client.call("task.list", { limit: 10 });
    expect(taskList.tasks.some((t) => t.taskId === taskId)).toBe(true);

    const tipStatus = await client.call("upgrade_tip.status", {});
    expect(tipStatus.visible).toBe(true);
    expect(tipStatus.message).toBe(UPGRADE_TIP_COPY);
    const tipDismissed = await client.call("upgrade_tip.dismiss", {});
    expect(tipDismissed.dismissed).toBe(true);
    expect(tipDismissed.visible).toBe(false);

    const auditList = await client.call("audit.list", { limit: 10 });
    expect(auditList.tasks.some((t) => t.taskId === taskId)).toBe(true);
    const auditShow = await client.call("audit.show", { taskId });
    expect(auditShow.entries.length).toBeGreaterThanOrEqual(3);

    // Locked-PC check (§1.1): desktop refused, browser allowed
    desktopLocked = true;
    const lockedDesktop = await client.call("task.submit", {
      command: "Notepad kholo",
      source: "telegram",
      requiresDesktop: true,
    });
    expect(lockedDesktop.refusedDueToLock).toBe(true);
    expect(lockedDesktop.messageHinglish).toBe(DESKTOP_LOCKED_MESSAGE_HINGLISH);
    expect(lockedDesktop.task.status).toBe("blocked");

    const lockedBrowser = await client.call("task.submit", {
      command: "GSTIN status check karo",
      source: "telegram",
      requiresDesktop: false,
    });
    expect(lockedBrowser.refusedDueToLock).toBeUndefined();
    desktopLocked = false;

    // T3 approval (§5.4): voice-only MUST be rejected, UI/Telegram succeeds
    const t3Promise = daemon.enqueueApproval({
      taskId,
      tier: "T3",
      action: { type: "click", target: "Pay Now" },
      reason: "Payment confirmation",
      summaryHinglish: "Rs 755 payment confirm karun?",
      domainOrApp: "irctc.co.in",
    });

    const pendingApprovals = await client.call("approval.list", {});
    expect(pendingApprovals.approvals.length).toBe(1);
    const t3Item = pendingApprovals.approvals[0]!;
    expect(t3Item.voiceAllowed).toBe(false);
    expect(t3Item.requiresFreshConfirmation).toBe(true);

    // Even when caller omits `tier`, Core enforces T3_VOICE_FORBIDDEN on stored tier!
    await expect(
      client.call("approval.respond", {
        approvalId: t3Item.approvalId,
        approved: true,
        channel: "voice",
        pushToTalkVerified: true,
      }),
    ).rejects.toMatchObject({
      code: DESKTOP_RPC_ERROR_CODES.T3_VOICE_FORBIDDEN,
    });

    // Fail-closed: T3 approval MUST reject omitted freshConfirmation and wrong nonce!
    await expect(
      client.call("approval.respond", {
        approvalId: t3Item.approvalId,
        approved: true,
        channel: "tauri",
        nonce: t3Item.nonce,
      }),
    ).rejects.toMatchObject({
      code: DESKTOP_RPC_ERROR_CODES.INVALID_PARAMS,
    });

    await expect(
      client.call("approval.respond", {
        approvalId: t3Item.approvalId,
        approved: true,
        channel: "tauri",
        freshConfirmation: true,
        nonce: "wrong-nonce-value",
      }),
    ).rejects.toMatchObject({
      code: DESKTOP_RPC_ERROR_CODES.UNAUTHORIZED,
    });

    // Still pending after rejected attempts -> approve via Tauri UI with explicit freshConfirmation + nonce
    const t3Resp = await client.call("approval.respond", {
      approvalId: t3Item.approvalId,
      approved: true,
      channel: "tauri",
      freshConfirmation: true,
      nonce: t3Item.nonce,
    });
    expect(t3Resp.accepted).toBe(true);
    expect(t3Resp.approval?.status).toBe("approved");
    expect((await t3Promise).approved).toBe(true);

    // T2 approval via voice requires pushToTalkVerified: true
    const t2Promise = daemon.enqueueApproval({
      taskId,
      tier: "T2",
      action: { type: "click", target: "Submit" },
      reason: "Form submission",
      summaryHinglish: "Form submit karun?",
    });
    const t2Item = (await client.call("approval.list", {})).approvals[0]!;
    await expect(
      client.call("approval.respond", {
        approvalId: t2Item.approvalId,
        approved: true,
        channel: "voice",
      }),
    ).rejects.toThrow(/push-to-talk/i);
    const t2Resp = await client.call("approval.respond", {
      approvalId: t2Item.approvalId,
      approved: true,
      channel: "voice",
      pushToTalkVerified: true,
    });
    expect(t2Resp.accepted).toBe(true);
    expect((await t2Promise).approved).toBe(true);

    // CAPTCHA handover (§5.1)
    const handoverPromise = daemon.enqueueHandover({
      taskId,
      reason: "captcha",
      url: "http://127.0.0.1:4100/captcha",
    });
    const handovers = await client.call("handover.list", {});
    expect(handovers.handovers.length).toBe(1);
    expect(handovers.handovers[0]!.messageHinglish).toBe(
      CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
    );
    const hCont = await client.call("handover.continue", {
      handoverId: handovers.handovers[0]!.handoverId,
      action: "continue",
    });
    expect(hCont.ok).toBe(true);
    expect(await handoverPromise).toBe("continue");

    // Verify pushed core.event notifications arrived over the live named pipe
    await waitUntil(
      () =>
        receivedEvents.some((e) => e.event === "task_step") &&
        receivedEvents.some((e) => e.event === "approval_requested") &&
        receivedEvents.some((e) => e.event === "approval_resolved") &&
        receivedEvents.some((e) => e.event === "handover_requested") &&
        receivedEvents.some((e) => e.event === "upgrade_tip_available"),
      2_000,
    );

    // task.cancel on an unknown task returns cancelled: false cleanly
    const cancelRes = await client.call("task.cancel", {
      taskId: "nonexistent-task",
    });
    expect(cancelRes.cancelled).toBe(false);

    // kill_switch.trigger over pipe (non-shutdown keeps daemon alive)
    const ksRes = await client.call("kill_switch.trigger", {
      source: "tauri",
      reason: "User clicked emergency stop",
      shutdownDaemon: false,
    });
    expect(ksRes.triggered).toBe(true);
    expect(daemon.isRunning).toBe(true);

    // Signalling named stop event cleanly shuts down daemon (< 2s)
    const stopStart = Date.now();
    signalStopEvent(daemon.stopEventName);
    await waitUntil(() => !daemon.isRunning, 2_000);
    expect(Date.now() - stopStart).toBeLessThan(2_000);

    // Verify ZERO raw secret leaked anywhere in stateDir files
    for (const fileName of fs.readdirSync(stateDir)) {
      if (fileName.endsWith(".json") || fileName.endsWith(".yaml")) {
        const content = fs.readFileSync(path.join(stateDir, fileName), "utf8");
        expect(content).not.toContain(rawSecret);
      }
    }
  });
});

describe("CLI Wiring for Weeks 10-11 Subcommands", () => {
  it("supports --version, tier --json, service xml, and rejects --token flag", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    console.error = () => undefined;

    try {
      expect(await runCli(["--version"])).toBe(0);
      expect(logs.join("\n")).toContain("karta 0.0.1");

      logs.length = 0;
      expect(await runCli(["tier", "--override", "lite", "--json"])).toBe(0);
      const tierJson = JSON.parse(logs.join("\n")) as HardwareTierReport;
      expect(tierJson.effectiveTier).toBe("lite");
      expect(tierJson.recommendedCtxSize).toBe(8192);

      // Verify --tier alias (used by installer/post-install.ps1)
      logs.length = 0;
      expect(await runCli(["tier", "--json", "--tier", "lite"])).toBe(0);
      const tierAliasJson = JSON.parse(logs.join("\n")) as HardwareTierReport;
      expect(tierAliasJson.effectiveTier).toBe("lite");
      expect(tierAliasJson.recommendedCtxSize).toBe(8192);

      logs.length = 0;
      expect(
        await runCli([
          "service",
          "xml",
          "--task-name",
          "KartaTestXmlOnly",
          "--node-exe",
          "C:\\Karta\\node.exe",
          "--core-mjs",
          "C:\\Karta\\core.mjs",
        ]),
      ).toBe(0);
      const xmlOut = logs.join("\n");
      expect(xmlOut).toContain("<LogonTrigger>");
      expect(xmlOut).toContain("<LogonType>InteractiveToken</LogonType>");
      expect(xmlOut).not.toContain("S4U");
      expect(xmlOut).not.toContain("BootTrigger");

      // Secret hygiene: --token CLI flag must be refused
      expect(await runCli(["telegram", "set-token", "--token=123:abc"])).toBe(1);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
  });
});
