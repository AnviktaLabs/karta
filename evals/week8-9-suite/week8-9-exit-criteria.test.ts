import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli, VoiceApprovalController } from "@anvikta-labs/karta-core";
import {
  HINDI_OCR_INSTALL_COMMAND,
  HINDI_OCR_REQUIRED_CAPABILITY,
  LITE_RAM_BUDGET_MB,
} from "@anvikta-labs/karta-shared";
import {
  DesktopDriver,
  GemmaAudioLoopbackError,
  NativeHostClient,
  NativeVault,
  OcrDriver,
  VoiceDriver,
} from "../../packages/drivers/dist/index.js";
import {
  ALL_AUGMENTATIONS,
  ALL_MAJOR_INTENTS,
  ALL_VOICES,
  REPORT_JSON_PATH,
  REPORT_MD_PATH,
  createSilenceWavBuffer,
  isValidWavBuffer,
  loadRealHumanCommandSlice,
  loadSyntheticEvalSlice,
  measureProcessTreeRssMb,
  renderTextLinesToPngBuffer,
  renderWeek89MarkdownReport,
  type Week89EvalReport,
} from "./run-week8-9-eval.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

let trackedHostPid: number | null = null;
const trackedChildPids = new Set<number>();
let trackedVaultCleared = false;
let trackedVaultLeftoverCount = -1;
const suiteAppDataExistedBefore = getAppDataKartaExists();

function getAppDataKartaExists(): boolean {
  const appData =
    process.env["APPDATA"] ?? path.join(os.homedir(), "AppData", "Roaming");
  return fs.existsSync(path.join(appData, "Karta"));
}

describe("Weeks 8-9 Evaluation Slices & Utilities", () => {
  it("loads a deterministic 48-clip stratified synthetic slice balanced across all 4 augmentations, 5 voices, and 11 intents", () => {
    const slice = loadSyntheticEvalSlice();
    expect(slice).toHaveLength(48);

    const byAug = new Map<string, number>();
    const byVoice = new Map<string, number>();
    const byIntent = new Map<string, number>();

    for (const item of slice) {
      expect(item.row.eval_subset).toBe(true);
      expect(fs.existsSync(item.wavPath)).toBe(true);
      byAug.set(item.row.augmentation, (byAug.get(item.row.augmentation) ?? 0) + 1);
      byVoice.set(item.row.voice, (byVoice.get(item.row.voice) ?? 0) + 1);
      byIntent.set(item.row.intent, (byIntent.get(item.row.intent) ?? 0) + 1);
    }

    for (const aug of ALL_AUGMENTATIONS) {
      expect(byAug.get(aug)).toBe(12);
    }
    for (const voice of ALL_VOICES) {
      expect(byVoice.get(voice) ?? 0).toBeGreaterThanOrEqual(8);
    }
    for (const intent of ALL_MAJOR_INTENTS) {
      expect(byIntent.get(intent) ?? 0).toBeGreaterThanOrEqual(4);
    }
  });

  it("loads 4 distinct real human MUCS 2021 speakers and 1 Logatra held-out clip with verified WAV files", () => {
    const { commands, logatraClip } = loadRealHumanCommandSlice();
    expect(commands).toHaveLength(4);
    const speakers = new Set(commands.map((c) => c.row.speaker_id));
    expect(speakers.size).toBe(4);
    for (const cmd of commands) {
      expect(fs.existsSync(cmd.wavPath)).toBe(true);
    }
    expect(fs.existsSync(logatraClip.wavPath)).toBe(true);
  });

  it("generates valid silence WAV and crisp OCR fixture PNG buffers and enforces record-smoke non-TTY guard", async () => {
    const silence = createSilenceWavBuffer(1_200, 16_000);
    expect(isValidWavBuffer(silence)).toBe(true);
    expect(silence.length).toBeGreaterThan(30_000);

    const png = renderTextLinesToPngBuffer(["Karta Fixture Check", "Line Two"], {
      fontSize: 28,
    });
    expect(png.length).toBeGreaterThan(500);
    expect(png[0]).toBe(0x89);
    expect(png[1]).toBe(0x50);

    const errs: string[] = [];
    const origErr = console.error;
    let code = 0;
    try {
      console.error = (...a: unknown[]) => {
        errs.push(a.map(String).join(" "));
      };
      code = await runCli(["voice", "record-smoke", "--count", "3"]);
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(1);
    expect(errs.join(" ")).toMatch(/interactive tty/i);
  });
});

describe("Weeks 8-9 Live Native Host Integration (VAD, ASR, TTS, Idle Unload, §5.4 Security, Hindi OCR)", () => {
  const vaultNamespace = `karta-vitest-w89-${crypto.randomUUID().slice(0, 8)}`;
  const vault = new NativeVault({ namespace: vaultNamespace });
  const hostClient = new NativeHostClient({
    vaultNamespace,
    autoRestart: false,
    verifyPipeDaclOnConnect: true,
    startupTimeoutMs: 15_000,
    requestTimeoutMs: 60_000,
  });
  const voiceDriver = new VoiceDriver({ hostClient });
  const ocrDriver = new OcrDriver({ hostClient });
  const desktopDriver = new DesktopDriver({ hostClient, vault });

  beforeAll(async () => {
    await hostClient.start();
    trackedHostPid = hostClient.getHealth().pid;
  }, 30_000);

  afterAll(async () => {
    const pidNow = hostClient.getHealth().pid;
    if (pidNow) {
      trackedHostPid = pidNow;
      for (const child of measureProcessTreeRssMb(null, pidNow).childProcesses) {
        trackedChildPids.add(child.pid);
      }
    }
    await hostClient.stop().catch(() => undefined);
    vault.clearNamespace();
    trackedVaultLeftoverCount = vault.listEntries().length;
    trackedVaultCleared = trackedVaultLeftoverCount === 0;
    await sleep(400);
  });

  it("enforces protected current-user pipe DACL and zero unexpected stdout bytes", () => {
    const health = hostClient.getHealth();
    const dacl = hostClient.getLastPipeDaclVerification();
    expect(health.connected).toBe(true);
    expect(health.pid).toBeGreaterThan(0);
    expect(hostClient.getUnexpectedStdout().length).toBe(0);
    expect(dacl?.currentUserOnly).toBe(true);
    expect(dacl?.daclProtected).toBe(true);
  });

  it("runs live Silero VAD (speech detection + silence rejection) and Lite whisper-hinglish-swift ASR on synthetic and real human WAVs", async () => {
    const slice = loadSyntheticEvalSlice(1);
    const synthWav = slice[0]!.wavPath;

    const speechVad = await voiceDriver.detectSpeech(
      { wavPath: synthWav },
      { trimSilence: true },
    );
    expect(speechVad.speechDetected).toBe(true);
    expect(speechVad.segments.length).toBeGreaterThan(0);
    expect(speechVad.speechDurationMs).toBeGreaterThan(0);

    const silenceWav = createSilenceWavBuffer(1_200, 16_000);
    const silenceVad = await voiceDriver.detectSpeech({ wavBuffer: silenceWav });
    expect(silenceVad.speechDetected).toBe(false);

    const synthAsr = await voiceDriver.transcribe(
      speechVad.trimmedWavBase64
        ? { wavBase64: speechVad.trimmedWavBase64 }
        : { wavPath: synthWav },
      { backend: "whisper-hinglish-swift" },
    );
    expect(synthAsr.backend).toBe("whisper-hinglish-swift");
    expect(synthAsr.text.trim().length).toBeGreaterThan(5);
    expect(synthAsr.text.toLowerCase()).toMatch(/lucknow|delhi|train|sunday/);

    const { commands } = loadRealHumanCommandSlice();
    const escapeCmd = commands.find((c) => c.spec.id === "RC-04")!;
    const humanAsr = await voiceDriver.transcribe(
      { wavPath: escapeCmd.wavPath },
      { backend: "whisper-hinglish-swift" },
    );
    expect(humanAsr.text.trim().length).toBeGreaterThan(5);
    expect(humanAsr.text.toLowerCase()).toMatch(/escape|prastuti|bahar|baahar/);
  }, 60_000);

  it("synthesizes valid Hinglish WAV via live ONNX TTS and auto-unloads idle VAD/ASR/TTS with measurable RSS drop", async () => {
    await voiceDriver.configure({ idleTimeoutMs: 2_000, threads: 4 });
    const statusBefore = await voiceDriver.getStatus();

    const tts = await voiceDriver.speak(
      "Delhi se Jaipur ke liye 3 trains mili hain.",
      { play: false },
    );
    const wavBuf = Buffer.from(tts.wavBase64, "base64");
    expect(isValidWavBuffer(wavBuf)).toBe(true);
    expect(wavBuf.length).toBeGreaterThan(1_000);
    expect(tts.sampleRate).toBeGreaterThanOrEqual(16_000);

    const hostPid = hostClient.getHealth().pid;
    const statusLoaded = await voiceDriver.getStatus();
    const memLoaded = measureProcessTreeRssMb(null, hostPid);
    for (const child of memLoaded.childProcesses) {
      trackedChildPids.add(child.pid);
    }
    const loadedHostRss = Math.max(
      statusLoaded.processRssMb,
      memLoaded.hostWorkingSetMb + memLoaded.childWorkingSetMb,
    );

    // Wait for automatic background idle unload (no manual voice.unload call)
    let statusAfter = statusLoaded;
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      await sleep(500);
      statusAfter = await voiceDriver.getStatus();
      if (!statusAfter.asrLoaded && !statusAfter.ttsLoaded && !statusAfter.vadLoaded) {
        break;
      }
    }
    await sleep(300);
    const memAfter = measureProcessTreeRssMb(null, hostPid);
    const unloadedHostRss =
      memAfter.hostWorkingSetMb + memAfter.childWorkingSetMb;

    expect(statusAfter.asrLoaded).toBe(false);
    expect(statusAfter.ttsLoaded).toBe(false);
    expect(statusAfter.unloadCount).toBeGreaterThan(statusBefore.unloadCount);
    expect(loadedHostRss - unloadedHostRss).toBeGreaterThan(0);
  }, 45_000);

  it("enforces all §5.4 voice approval security invariants and strict gemma-4-e2b-audio loopback guard", async () => {
    const livePlayback = await voiceDriver.getPlaybackStatus();
    expect(typeof livePlayback.kartaAudioPlaying).toBe("boolean");

    let killCount = 0;
    const controller = new VoiceApprovalController({
      playbackStatusProvider: async () => ({
        kartaAudioPlaying: false,
        activeAudioSessions: [],
      }),
      onKillSwitch: () => {
        killCount += 1;
      },
    });

    const alwaysOn = await controller.evaluateTranscript("haan", {
      tier: "T2",
      actionSummary: "Send email",
    });
    expect(alwaysOn.approved).toBe(false);
    expect(alwaysOn.outcome).toBe("rejected_no_ptt");

    const pttPlaying = controller.beginPushToTalk({ source: "hotkey" });
    controller.setKartaBrowserAudioPlaying(true);
    const whilePlaying = await controller.evaluateTranscript("haan", {
      tier: "T2",
      actionSummary: "Send email",
      pushToTalkToken: pttPlaying.token,
    });
    controller.setKartaBrowserAudioPlaying(false);
    controller.endPushToTalk(pttPlaying.token);
    expect(whilePlaying.approved).toBe(false);
    expect(whilePlaying.outcome).toBe("rejected_audio_playing");

    const pttT3 = controller.beginPushToTalk({ source: "ui_tap" });
    const t3Attempt = await controller.evaluateTranscript("haan", {
      tier: "T3",
      actionSummary: "Confirm IRCTC payment",
      pushToTalkToken: pttT3.token,
    });
    controller.endPushToTalk(pttT3.token);
    expect(t3Attempt.approved).toBe(false);
    expect(t3Attempt.outcome).toBe("rejected_t3_requires_ui_or_telegram");

    const pttT2 = controller.beginPushToTalk({ source: "hotkey" });
    const t2Approved = await controller.evaluateTranscript("haan kar do", {
      tier: "T2",
      actionSummary: "Send email",
      pushToTalkToken: pttT2.token,
    });
    controller.endPushToTalk(pttT2.token);
    expect(t2Approved.approved).toBe(true);
    expect(t2Approved.outcome).toBe("approved");

    controller.setKartaBrowserAudioPlaying(true);
    const killRes = await controller.evaluateTranscript("ruko", {
      tier: "T2",
      actionSummary: "Active automation",
    });
    controller.setKartaBrowserAudioPlaying(false);
    expect(killRes.approved).toBe(false);
    expect(killRes.outcome).toBe("kill_switch");
    expect(killCount).toBe(1);

    expect(
      () =>
        new VoiceDriver({
          hostClient,
          gemmaAudioEndpoint: "https://remote.invalid/v1",
        }),
    ).toThrow(GemmaAudioLoopbackError);
  });

  it("verifies live Windows Hindi OCR language pack check, OCR vault canary redaction (0 leaks), and CAPTCHA refusal", async () => {
    const firstRun = await ocrDriver.checkHindiOcrFirstRun();
    expect(firstRun.requiredCapability).toBe(HINDI_OCR_REQUIRED_CAPABILITY);
    expect(firstRun.installCommand).toContain(HINDI_OCR_INSTALL_COMMAND);
    expect(firstRun.status.installedLanguages.length).toBeGreaterThan(0);
    expect(firstRun.userNotice.length).toBeGreaterThan(10);

    // Register isolated canary secret in DPAPI vault + native host redaction table
    const canaryKey = "vitest_ocr_canary";
    const canaryDigits = String(crypto.randomInt(222222, 999999)).replace(/[01]/g, "7");
    const canarySecret = `KartaTestSecret${canaryDigits}`;
    vault.setSecret(canaryKey, canarySecret, ["app:karta-vitest-ocr.exe"]);
    await desktopDriver.registerRedactionKey(canaryKey);

    const pngWithCanary = renderTextLinesToPngBuffer(
      [
        "Karta Vault OCR Check",
        `Code ${canarySecret}`,
        "Done Verified",
      ],
      { fontSize: 28 },
    );
    const ocrRes = await ocrDriver.recognize(
      { pngBuffer: pngWithCanary },
      { language: firstRun.status.activeLanguage },
    );
    expect(JSON.stringify(ocrRes)).not.toContain(canarySecret);
    expect(ocrRes.redactedCount).toBeGreaterThanOrEqual(1);
    expect(ocrRes.text).toContain(`[vault:${canaryKey}]`);
    expect(ocrRes.text.toLowerCase()).toContain("karta");

    // CAPTCHA region refusal (both client flag and host cue detection)
    const captchaPng = renderTextLinesToPngBuffer([
      "Verify you are human",
      "Enter CAPTCHA code: Z9M4Q",
    ]);
    const clientRefused = await ocrDriver.recognize(
      { pngBuffer: captchaPng },
      { isCaptchaRegion: true },
    );
    expect(clientRefused.captchaRefused).toBe(true);
    expect(clientRefused.text).toBe("");
    expect(clientRefused.lines).toHaveLength(0);

    const hostRefused = await hostClient.call<Record<string, unknown>>(
      "ocr.recognize",
      {
        pngBase64: captchaPng.toString("base64"),
        isCaptchaRegion: false,
      },
    );
    expect(hostRefused["captchaRefused"]).toBe(true);
    expect(String(hostRefused["text"] ?? "")).toBe("");

    expect(hostClient.getUnexpectedStdout().length).toBe(0);
  }, 45_000);
});

describe("Weeks 8-9 Cleanup, Hygiene & Report Consistency", () => {
  it("terminates its spawned native host and whisper child processes cleanly with 0 leftover vault credentials and %APPDATA%\\Karta untouched", () => {
    expect(trackedHostPid).toBeGreaterThan(0);
    expect(isPidAlive(trackedHostPid)).toBe(false);
    for (const childPid of trackedChildPids) {
      expect(isPidAlive(childPid), `Child process PID ${childPid} still alive`).toBe(false);
    }
    expect(trackedVaultCleared).toBe(true);
    expect(trackedVaultLeftoverCount).toBe(0);
    expect(getAppDataKartaExists()).toBe(suiteAppDataExistedBefore);
  });

  it("validates Weeks 8-9 generated JSON and Markdown reports when present", () => {
    if (!fs.existsSync(REPORT_JSON_PATH) || !fs.existsSync(REPORT_MD_PATH)) {
      return;
    }
    const report = JSON.parse(
      fs.readFileSync(REPORT_JSON_PATH, "utf8"),
    ) as Week89EvalReport;
    const md = fs.readFileSync(REPORT_MD_PATH, "utf8");
    const regeneratedMd = renderWeek89MarkdownReport(report);

    expect(md).toBe(regeneratedMd);
    expect(report.exitCriteriaVerdicts.syntheticIntentGe85).toBe(true);
    expect(report.track1Synthetic.intentAccuracyPct).toBeGreaterThanOrEqual(85);
    expect(report.exitCriteriaVerdicts.realCommandsPassEndToEnd).toBe(true);
    expect(report.track2RealCommands.realHumanPassedCount).toBeGreaterThanOrEqual(3);
    expect(report.exitCriteriaVerdicts.liteRamWithinBudgetAndUnloads).toBe(true);
    expect(report.track3LiteRam.overallPeakCombinedRssMb).toBeLessThanOrEqual(
      LITE_RAM_BUDGET_MB,
    );
    expect(report.exitCriteriaVerdicts.securityAndHindiOcrPass).toBe(true);
    expect(report.exitCriteriaVerdicts.hygieneClean).toBe(true);
    expect(report.exitCriteriaVerdicts.allPassed).toBe(true);
  });
});
