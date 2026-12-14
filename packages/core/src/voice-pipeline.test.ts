import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HINDI_OCR_INSTALL_COMMAND,
  HINDI_OCR_REQUIRED_CAPABILITY,
  createDefaultConfig,
  resolveHardwareProfile,
  type ApprovalRequest,
  type HinglishIntent,
} from "@anvikta-labs/karta-shared";
import {
  UsageTracker,
  type KartaBrain,
  type ResolveModelOptions,
  type RoleResolution,
} from "@anvikta-labs/karta-brain";
import {
  GemmaAudioLoopbackError,
  OcrDriver,
  VoiceDriver,
  encodePcm16ToWavBuffer,
  normalizeStrictGemmaAudioEndpoint,
  parseWavDurationMs,
  type VoiceHostClientLike,
} from "@anvikta-labs/karta-drivers";
import { runCli } from "./cli.js";
import {
  VoiceApprovalController,
  createVoiceApprovalHandler,
} from "./voice-approval.js";
import { VoicePipeline } from "./voice-pipeline.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "karta-voice-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSilentWavBuffer(durationMs = 500, sampleRate = 16_000): Buffer {
  const numSamples = Math.round((sampleRate * durationMs) / 1000);
  const pcm = Buffer.alloc(numSamples * 2);
  return encodePcm16ToWavBuffer(pcm, sampleRate, 1);
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMockHostClient(
  handlers: Record<
    string,
    (params?: Record<string, unknown>) => unknown | Promise<unknown>
  >,
): VoiceHostClientLike & {
  calls: Array<{ method: string; params?: Record<string, unknown> }>;
  started: boolean;
  stopped: boolean;
} {
  const client = {
    calls: [] as Array<{ method: string; params?: Record<string, unknown> }>,
    started: false,
    stopped: false,
    async start() {
      client.started = true;
    },
    async stop() {
      client.stopped = true;
    },
    async call<TResult = unknown>(
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> {
      client.calls.push({ method, params });
      const fn = handlers[method];
      if (!fn) {
        throw new Error(`Unexpected mock host RPC method: ${method}`);
      }
      return (await fn(params)) as TResult;
    },
  };
  return client;
}

function createMockVoiceBrain(
  responder: (promptText: string) => HinglishIntent | string,
): {
  brain: KartaBrain;
  resolveRoleSpy: ReturnType<typeof vi.fn>;
  generateCalls: number;
} {
  let generateCalls = 0;
  const mockModel = new MockLanguageModelV3({
    doGenerate: async (opts) => {
      generateCalls += 1;
      const promptText = JSON.stringify(opts.prompt);
      const out = responder(promptText);
      const text = typeof out === "string" ? out : JSON.stringify(out);
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: {
            total: 120,
            noCache: 120,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: 45,
            text: 45,
            reasoning: undefined,
          },
        },
        warnings: [],
      };
    },
  });

  const config = createDefaultConfig();
  const hardware = resolveHardwareProfile("lite", 8 * 1024 ** 3);
  const usage = new UsageTracker(config.cost_guard, { storagePath: null });

  const resolveRoleSpy = vi.fn(
    (role: "fast" | "planner" | "vision" | "asr_fallback", opts?: ResolveModelOptions): RoleResolution => ({
      role,
      requestedSpec: "local:lfm3-1.7b",
      effectiveSpec: "local:lfm3-1.7b",
      provider: "local",
      modelId: "lfm3-1.7b",
      isLocal: true,
      fallbackUsed: false,
      mode: "model",
      disableThinking: opts?.disableThinking ?? role === "fast",
      model: mockModel,
    }),
  );

  const brain: KartaBrain = {
    config,
    hardware,
    registeredProviders: ["local"],
    detectedKeys: new Map(),
    isLocalOnly: true,
    usage,
    getModel: () => mockModel,
    resolveRole: resolveRoleSpy,
    getUpgradeTip: () => undefined,
  };

  return {
    brain,
    resolveRoleSpy,
    get generateCalls() {
      return generateCalls;
    },
  };
}

describe("VoiceDriver & Standard gemma-4-e2b-audio fallback (§2.4, §2.5)", () => {
  it("encodes PCM16 to WAV and parses duration accurately", () => {
    const wav = makeSilentWavBuffer(1250, 16_000);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(parseWavDurationMs(wav)).toBe(1250);
  });

  it("enforces strict 127.0.0.1 loopback guard on gemmaAudioEndpoint and refuses all non-loopback hosts", async () => {
    const forbiddenEndpoints = [
      "https://api.openai.com/v1",
      "http://192.168.1.50:8080",
      "http://0.0.0.0:8080",
      "http://localhost:8080/v1",
      "http://127.0.0.1.evil.com:8080/v1",
      "http://[::1]:8080/v1",
      "http://user:pass@127.0.0.1:8080/v1",
      "file:///etc/passwd",
      "not-a-url",
    ];

    for (const bad of forbiddenEndpoints) {
      expect(() => normalizeStrictGemmaAudioEndpoint(bad)).toThrow(
        GemmaAudioLoopbackError,
      );
      expect(() => new VoiceDriver({ gemmaAudioEndpoint: bad })).toThrow(
        GemmaAudioLoopbackError,
      );
    }

    expect(normalizeStrictGemmaAudioEndpoint("http://127.0.0.1:8089")).toBe(
      "http://127.0.0.1:8089/v1/chat/completions",
    );
    expect(normalizeStrictGemmaAudioEndpoint("http://127.0.0.1:8089/v1")).toBe(
      "http://127.0.0.1:8089/v1/chat/completions",
    );
    expect(
      normalizeStrictGemmaAudioEndpoint(
        "http://127.0.0.1:8089/v1/chat/completions",
      ),
    ).toBe("http://127.0.0.1:8089/v1/chat/completions");

    const fetchSpy = vi.fn();
    const host = createMockHostClient({});
    const driver = new VoiceDriver({ hostClient: host, fetchImpl: fetchSpy });

    await expect(
      driver.transcribeWithGemmaAudio(
        { wavBuffer: makeSilentWavBuffer(300) },
        { endpoint: "https://remote-asr.example.com/v1" },
      ),
    ).rejects.toThrow(GemmaAudioLoopbackError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("escalates low-confidence Lite ASR to loopback 127.0.0.1 gemma-4-e2b-audio via input_audio WAV", async () => {
    const host = createMockHostClient({
      "voice.transcribe": () => ({
        text: "kal subah dilli se jaipur",
        backend: "whisper-hinglish-swift",
        language: "hi-Latn",
        durationMs: 420,
        audioDurationMs: 2000,
        rtf: 0.21,
        confidence: 0.31,
        segments: [],
        fallbackUsed: false,
        processRssMb: 380,
      }),
    });

    const fetchSpy = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(String(input)).toBe("http://127.0.0.1:18089/v1/chat/completions");
      expect(init?.redirect).toBe("error");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body["chat_template_kwargs"]).toEqual({ enable_thinking: false });
      const messages = body["messages"] as Array<{ content: Array<Record<string, unknown>> }>;
      expect(messages[0]?.content[0]?.["type"]).toBe("input_audio");
      const inputAudio = messages[0]?.content[0]?.["input_audio"] as Record<string, unknown>;
      expect(inputAudio["format"]).toBe("wav");
      expect(typeof inputAudio["data"]).toBe("string");

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '"Kal subah Delhi se Jaipur ki train dekho"',
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const driver = new VoiceDriver({
      hostClient: host,
      gemmaAudioEndpoint: "http://127.0.0.1:18089",
      asrFallbackEnabled: true,
      asrFallbackConfidenceThreshold: 0.55,
      fetchImpl: fetchSpy as typeof fetch,
    });

    const res = await driver.transcribe({ wavBuffer: makeSilentWavBuffer(2000) });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res.backend).toBe("gemma-4-e2b-audio");
    expect(res.fallbackUsed).toBe(true);
    expect(res.text).toBe("Kal subah Delhi se Jaipur ki train dekho");
    expect(res.audioDurationMs).toBe(2000);
  });

  it("gracefully falls back to Lite whisper-hinglish-swift when Standard 127.0.0.1 endpoint is not running", async () => {
    const host = createMockHostClient({
      "voice.transcribe": () => ({
        text: "Notepad open karo",
        backend: "whisper-hinglish-swift",
        language: "hi-Latn",
        durationMs: 310,
        audioDurationMs: 1200,
        rtf: 0.258,
        confidence: 0.38,
        segments: [],
        fallbackUsed: false,
        processRssMb: 360,
      }),
    });

    const failingFetch = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:18099");
    });

    const driver = new VoiceDriver({
      hostClient: host,
      gemmaAudioEndpoint: "http://127.0.0.1:18099",
      asrFallbackEnabled: true,
      asrFallbackConfidenceThreshold: 0.55,
      fetchImpl: failingFetch as typeof fetch,
    });

    // Low-confidence Lite escalation fails cleanly back to Lite transcript
    const escalated = await driver.transcribe({
      wavBuffer: makeSilentWavBuffer(1200),
    });
    expect(escalated.backend).toBe("whisper-hinglish-swift");
    expect(escalated.text).toBe("Notepad open karo");

    // Explicit gemma-4-e2b-audio request gracefully falls back to Lite whisper-hinglish-swift
    const direct = await driver.transcribe(
      { wavBuffer: makeSilentWavBuffer(1200) },
      { backend: "gemma-4-e2b-audio" },
    );
    expect(direct.backend).toBe("whisper-hinglish-swift");
    expect(direct.fallbackUsed).toBe(true);
    expect(direct.text).toBe("Notepad open karo");
  });

  it("wraps voice.list_devices, status, configure, playback_status, speak, and unload cleanly", async () => {
    const host = createMockHostClient({
      "voice.list_devices": () => ({
        devices: [
          {
            id: "mic-1",
            name: "USB Mic",
            isDefault: true,
            channels: 1,
            sampleRate: 16_000,
            direction: "input",
          },
        ],
      }),
      "voice.status": () => ({
        vadLoaded: false,
        asrLoaded: true,
        asrBackend: "whisper-hinglish-swift",
        ttsLoaded: false,
        idleTimeoutMs: 120_000,
        processRssMb: 310.5,
        peakRssMb: 412.2,
        unloadCount: 1,
        kartaAudioPlaying: false,
        activeAudioSessions: [],
      }),
      "voice.configure": (params) => ({
        vadLoaded: false,
        asrLoaded: false,
        asrBackend: null,
        ttsLoaded: false,
        idleTimeoutMs: Number(params?.["idleTimeoutMs"] ?? 120_000),
        processRssMb: 42.0,
        peakRssMb: 412.2,
        unloadCount: 1,
        kartaAudioPlaying: false,
        activeAudioSessions: [],
      }),
      "voice.playback_status": () => ({
        kartaAudioPlaying: true,
        activeAudioSessions: [
          { pid: 4321, processName: "msedge.exe", state: "active", peak: 0.42 },
        ],
      }),
      "voice.speak": () => ({
        wavBase64: makeSilentWavBuffer(400).toString("base64"),
        sampleRate: 22_050,
        channels: 1,
        durationMs: 180,
        backend: "piper-hi-onnx",
        modelLoaded: true,
        played: false,
        processRssMb: 195.0,
      }),
      "voice.unload": (params) => ({
        beforeRssMb: 310.5,
        afterRssMb: 44.2,
        unloaded: [String(params?.["component"] ?? "all")],
        unloadCount: 2,
      }),
    });

    const driver = new VoiceDriver({ hostClient: host });
    const devices = await driver.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.name).toBe("USB Mic");

    const status = await driver.getStatus();
    expect(status.asrLoaded).toBe(true);
    expect(status.processRssMb).toBe(310.5);

    const configured = await driver.configure({ idleTimeoutMs: 5_000 });
    expect(configured.idleTimeoutMs).toBe(5_000);

    const playback = await driver.getPlaybackStatus();
    expect(playback.kartaAudioPlaying).toBe(true);
    expect(playback.activeAudioSessions[0]?.processName).toBe("msedge.exe");

    const tts = await driver.speak("Delhi se Jaipur ki trains dekh raha hoon.");
    expect(tts.modelLoaded).toBe(true);
    expect(tts.played).toBe(false);
    expect(tts.wavBase64.length).toBeGreaterThan(20);

    const unloaded = await driver.unload("asr");
    expect(unloaded.afterRssMb).toBeLessThan(unloaded.beforeRssMb);
    expect(unloaded.unloaded).toEqual(["asr"]);
  });
});

describe("OcrDriver (§3 Hindi OCR pack check & §5.1 CAPTCHA refusal)", () => {
  it("returns structured first-run Hindi OCR missing notice and PowerShell install command", async () => {
    const host = createMockHostClient({
      "ocr.check_language_pack": () => ({
        hindiInstalled: false,
        installedLanguages: ["en-US"],
        activeLanguage: "en-US",
        requiredCapability: HINDI_OCR_REQUIRED_CAPABILITY,
        installCommand: HINDI_OCR_INSTALL_COMMAND,
        notice:
          "Hindi OCR language pack missing; falling back to English-only (en-US).",
      }),
    });

    const ocr = new OcrDriver({ hostClient: host });
    const check = await ocr.checkHindiOcrFirstRun();
    expect(check.hindiInstalled).toBe(false);
    expect(check.needsInstall).toBe(true);
    expect(check.englishOnlyFallback).toBe(true);
    expect(check.requiredCapability).toBe("Language.Basic~~~hi-IN");
    expect(check.installCommand).toBe(
      "Add-WindowsCapability -Online -Name Language.Basic~~~hi-IN",
    );
    expect(check.userNotice).toContain("English-only");
    expect(check.userNoticeHinglish).toContain(HINDI_OCR_INSTALL_COMMAND);
  });

  it("enforces §5.1 CAPTCHA refusal client-side BEFORE calling ocr.recognize and propagates server-side refusals", async () => {
    const host = createMockHostClient({
      "ocr.recognize": () => ({
        language: "en-US",
        hindiUsed: false,
        text: "SHOULD_BE_SCRUBBED",
        lines: [{ text: "SHOULD_BE_SCRUBBED", words: [] }],
        redactedCount: 0,
        captchaRefused: true,
        notice: "Host detected CAPTCHA cue.",
        durationMs: 12,
      }),
    });

    const ocr = new OcrDriver({ hostClient: host });

    // Client-side refusal: explicit isCaptchaRegion
    const r1 = await ocr.recognize(
      { pngBase64: "iVBORw0KGgo=" },
      { isCaptchaRegion: true },
    );
    expect(r1.captchaRefused).toBe(true);
    expect(r1.text).toBe("");
    expect(r1.lines).toEqual([]);
    expect(host.calls).toHaveLength(0);

    // Client-side refusal: target metadata indicating reCAPTCHA
    const r2 = await ocr.recognize(
      { pngBase64: "iVBORw0KGgo=" },
      { targetMeta: { id: "g-recaptcha-challenge", ariaLabel: "reCAPTCHA" } },
    );
    expect(r2.captchaRefused).toBe(true);
    expect(r2.text).toBe("");
    expect(host.calls).toHaveLength(0);

    // Client-side refusal: regionLabel
    const r3 = await ocr.recognize(
      { pngBase64: "iVBORw0KGgo=" },
      { regionLabel: "Verify you are human image crop" },
    );
    expect(r3.captchaRefused).toBe(true);
    expect(host.calls).toHaveLength(0);

    // Server-side refusal propagation scrubs any stray text/lines
    const r4 = await ocr.recognize({ pngBase64: "iVBORw0KGgo=" });
    expect(host.calls).toHaveLength(1);
    expect(r4.captchaRefused).toBe(true);
    expect(r4.text).toBe("");
    expect(r4.lines).toEqual([]);
  });
});

describe("VoiceApprovalController & createVoiceApprovalHandler (§5.4)", () => {
  it("enforces all §5.4 guards: always-on rejected, audio playing rejected, T3 rejected, T2 PTT silent accepted, kill-switch works without PTT", async () => {
    let hostAudioPlaying = false;
    const killEvents: string[] = [];

    const controller = new VoiceApprovalController({
      playbackStatusProvider: async () => ({
        kartaAudioPlaying: hostAudioPlaying,
        activeAudioSessions: hostAudioPlaying
          ? [{ pid: 9001, processName: "msedge.exe", state: "active", peak: 0.6 }]
          : [],
      }),
      onKillSwitch: (ev) => {
        killEvents.push(ev.transcript);
      },
    });

    // Always-on "haan" (no PTT) -> REJECTED
    const noPtt = await controller.evaluateTranscript("haan", {
      tier: "T2",
      actionSummary: "Email bhejna",
    });
    expect(noPtt.approved).toBe(false);
    expect(noPtt.outcome).toBe("rejected_no_ptt");

    // Active PTT + Karta browser audio playing -> REJECTED
    const ptt = controller.beginPushToTalk({ source: "hotkey" });
    controller.setKartaBrowserAudioPlaying(true);
    const browserAudioBlocked = await controller.evaluateTranscript("haan", {
      tier: "T2",
      actionSummary: "Email bhejna",
      pushToTalkToken: ptt.token,
    });
    expect(browserAudioBlocked.approved).toBe(false);
    expect(browserAudioBlocked.outcome).toBe("rejected_audio_playing");
    controller.setKartaBrowserAudioPlaying(false);

    // Active PTT + live WASAPI host audio playing -> REJECTED
    hostAudioPlaying = true;
    const hostAudioBlocked = await controller.evaluateTranscript("haan", {
      tier: "T2",
      actionSummary: "Email bhejna",
      pushToTalkToken: ptt.token,
    });
    expect(hostAudioBlocked.approved).toBe(false);
    expect(hostAudioBlocked.outcome).toBe("rejected_audio_playing");
    hostAudioPlaying = false;

    // T3 NEVER accepts voice alone — even with active PTT and silent audio
    const t3Blocked = await controller.evaluateTranscript("haan", {
      tier: "T3",
      actionSummary: "UPI payment confirm",
      pushToTalkToken: ptt.token,
    });
    expect(t3Blocked.approved).toBe(false);
    expect(t3Blocked.outcome).toBe("rejected_t3_requires_ui_or_telegram");
    expect(t3Blocked.messageHinglish.toLowerCase()).toMatch(/ui|telegram/);

    // Forged / mismatched PTT token -> REJECTED
    const wrongToken = await controller.evaluateTranscript("haan", {
      tier: "T2",
      actionSummary: "Email bhejna",
      pushToTalkToken: "forged-token-123",
    });
    expect(wrongToken.approved).toBe(false);
    expect(wrongToken.outcome).toBe("rejected_no_ptt");

    // T2 + valid active PTT + silent audio + "haan" -> APPROVED
    const t2Approved = await controller.evaluateTranscript("haan", {
      tier: "T2",
      actionSummary: "Email bhejna",
      pushToTalkToken: ptt.token,
    });
    expect(t2Approved.approved).toBe(true);
    expect(t2Approved.outcome).toBe("approved");

    // After ending PTT, same token is rejected
    expect(controller.endPushToTalk(ptt.token)).toBe(true);
    const afterEnd = await controller.evaluateTranscript("haan", {
      tier: "T2",
      actionSummary: "Email bhejna",
      pushToTalkToken: ptt.token,
    });
    expect(afterEnd.approved).toBe(false);
    expect(afterEnd.outcome).toBe("rejected_no_ptt");

    // Kill switch ("ruko" / "stop" / "band karo") works immediately even without PTT or while audio plays
    controller.setKartaBrowserAudioPlaying(true);
    const killed1 = await controller.evaluateTranscript("ruko", {
      tier: "T2",
      actionSummary: "Email bhejna",
    });
    expect(killed1.approved).toBe(false);
    expect(killed1.outcome).toBe("kill_switch");

    const killed2 = await controller.evaluateTranscript("band karo", {
      tier: "T3",
      actionSummary: "Payment",
    });
    expect(killed2.approved).toBe(false);
    expect(killed2.outcome).toBe("kill_switch");

    expect(killEvents).toEqual(["ruko", "band karo"]);
    expect(controller.getKillSwitchTriggeredCount()).toBe(2);
  });

  it("fails closed if live WASAPI playback status check throws", async () => {
    const controller = new VoiceApprovalController({
      playbackStatusProvider: async () => {
        throw new Error("WASAPI disconnected");
      },
    });
    const ptt = controller.beginPushToTalk();
    const res = await controller.evaluateTranscript("haan", {
      tier: "T2",
      actionSummary: "Submit form",
      pushToTalkToken: ptt.token,
    });
    expect(res.approved).toBe(false);
    expect(res.outcome).toBe("rejected_audio_playing");
  });

  it("createVoiceApprovalHandler integrates cleanly with executor.ts ApprovalHandler", async () => {
    const controller = new VoiceApprovalController({
      playbackStatusProvider: async () => ({
        kartaAudioPlaying: false,
        activeAudioSessions: [],
      }),
    });

    const uiFallback = vi.fn(async (req: ApprovalRequest) => ({
      approved: true,
      channel: "telegram" as const,
      reason: `Approved via Telegram button for ${req.tier}`,
      respondedAt: new Date().toISOString(),
      ...(req.widenEnvelopeTo ? { widenEnvelope: req.widenEnvelopeTo } : {}),
    }));

    let nextTranscript = "haan";
    const handler = createVoiceApprovalHandler(controller, uiFallback, {
      captureTranscript: (_req, ctrl) => {
        const ptt = ctrl.beginPushToTalk({ source: "ui_tap" });
        return { transcript: nextTranscript, pushToTalkToken: ptt.token };
      },
    });

    const t2Req: ApprovalRequest = {
      taskId: "t-1",
      tier: "T2",
      action: { type: "click", target: "@e5" },
      reason: "Submit form",
      summaryHinglish: "Form submit karun?",
    };
    const t2Res = await handler(t2Req);
    expect(t2Res.approved).toBe(true);
    expect(t2Res.channel).toBe("voice_ptt");
    expect(uiFallback).not.toHaveBeenCalled();

    // T3 NEVER accepts voice alone — routes directly to UI/Telegram fallback
    const t3Req: ApprovalRequest = {
      taskId: "t-2",
      tier: "T3",
      action: { type: "click", target: "@e9" },
      reason: "Complete booking",
      summaryHinglish: "Booking confirm karun?",
      widenEnvelopeTo: { maxTier: "T3" },
    };
    const t3Res = await handler(t3Req);
    expect(t3Res.approved).toBe(true);
    expect(t3Res.channel).toBe("telegram");
    expect(uiFallback).toHaveBeenCalledTimes(1);

    // Explicit voice denial rejects immediately WITHOUT calling UI fallback
    nextTranscript = "nahi";
    const deniedRes = await handler(t2Req);
    expect(deniedRes.approved).toBe(false);
    expect(deniedRes.channel).toBe("voice_ptt");
    expect(uiFallback).toHaveBeenCalledTimes(1);

    // Audio playing disables voice and falls back to UI/Telegram
    nextTranscript = "haan";
    controller.setKartaBrowserAudioPlaying(true);
    const audioFallbackRes = await handler(t2Req);
    expect(audioFallbackRes.approved).toBe(true);
    expect(audioFallbackRes.channel).toBe("telegram");
    expect(uiFallback).toHaveBeenCalledTimes(2);
  });
});

describe("VoicePipeline end-to-end orchestration", () => {
  it("rejects pure silence at Silero VAD without invoking ASR or LLM", async () => {
    const host = createMockHostClient({
      "voice.vad": () => ({
        speechDetected: false,
        segments: [],
        totalDurationMs: 1000,
        speechDurationMs: 0,
        durationMs: 18,
        modelLoaded: true,
        processRssMb: 55.4,
      }),
    });
    const voiceDriver = new VoiceDriver({ hostClient: host });
    const mockBrain = createMockVoiceBrain(() => {
      throw new Error("LLM must not be called on silence");
    });

    const pipeline = new VoicePipeline({ voiceDriver, brain: mockBrain.brain });
    const res = await pipeline.process({ wavBuffer: makeSilentWavBuffer(1000) });

    expect(res.status).toBe("no_speech");
    expect(res.vad?.speechDetected).toBe(false);
    expect(res.asr).toBeUndefined();
    expect(res.intent).toBeUndefined();
    expect(mockBrain.generateCalls).toBe(0);
    expect(res.metrics.vadMs).toBe(18);
    expect(res.metrics.processRssMb).toBe(55.4);
  });

  it("short-circuits kill-switch transcripts immediately without calling the LLM", async () => {
    const host = createMockHostClient({
      "voice.vad": () => ({
        speechDetected: true,
        segments: [{ startMs: 80, endMs: 650, confidence: 0.94 }],
        totalDurationMs: 900,
        speechDurationMs: 570,
        durationMs: 15,
        modelLoaded: true,
        processRssMb: 60.0,
      }),
      "voice.transcribe": () => ({
        text: "Ruko, abhi band karo!",
        backend: "whisper-hinglish-swift",
        language: "hi-Latn",
        durationMs: 240,
        audioDurationMs: 570,
        rtf: 0.42,
        confidence: 0.92,
        segments: [],
        fallbackUsed: false,
        processRssMb: 340.0,
      }),
    });

    const killSpy = vi.fn();
    const voiceDriver = new VoiceDriver({ hostClient: host });
    const mockBrain = createMockVoiceBrain(() => {
      throw new Error("LLM must NOT be invoked for kill switch");
    });

    const pipeline = new VoicePipeline({
      voiceDriver,
      brain: mockBrain.brain,
      onKillSwitch: killSpy,
    });

    const res = await pipeline.process({ wavBuffer: makeSilentWavBuffer(900) });
    expect(res.status).toBe("stopped");
    expect(res.killed).toBe(true);
    expect(res.intent?.intent).toBe("stop");
    expect(mockBrain.generateCalls).toBe(0);
    expect(killSpy).toHaveBeenCalledTimes(1);
  });

  it("runs VAD -> Lite ASR -> Hinglish NLU -> fast-role LLM (enable_thinking: false) -> execute -> ONNX TTS -> unload", async () => {
    const host = createMockHostClient({
      "voice.vad": () => ({
        speechDetected: true,
        segments: [{ startMs: 100, endMs: 2400, confidence: 0.96 }],
        totalDurationMs: 2600,
        speechDurationMs: 2300,
        trimmedWavBase64: makeSilentWavBuffer(2300).toString("base64"),
        durationMs: 22,
        modelLoaded: true,
        processRssMb: 62.5,
      }),
      "voice.transcribe": () => ({
        text: "i r c t c par kal subah dilli se jaipur ki train dekho",
        backend: "whisper-hinglish-swift",
        language: "hi-Latn",
        durationMs: 780,
        audioDurationMs: 2300,
        rtf: 0.339,
        confidence: 0.91,
        segments: [],
        fallbackUsed: false,
        processRssMb: 375.2,
      }),
      "voice.speak": () => ({
        wavBase64: makeSilentWavBuffer(600).toString("base64"),
        sampleRate: 22_050,
        channels: 1,
        durationMs: 165,
        backend: "piper-hi-onnx",
        modelLoaded: true,
        played: false,
        processRssMb: 210.4,
      }),
      "voice.unload": () => ({
        beforeRssMb: 375.2,
        afterRssMb: 48.0,
        unloaded: ["vad", "asr", "tts"],
        unloadCount: 1,
      }),
    });

    const voiceDriver = new VoiceDriver({ hostClient: host });
    const mockBrain = createMockVoiceBrain((promptText): HinglishIntent => {
      // Verify normalized canonical text and extracted station entities reached the fast model
      expect(promptText).toContain("IRCTC");
      expect(promptText).toContain("NDLS");
      expect(promptText).toContain("JP");
      return {
        intent: "search_train",
        domain: "irctc.co.in",
        slots: { from: "Delhi", to: "Jaipur", date: "tomorrow_morning" },
        requires_approval: false,
        suggested_tier: "T0",
        reply_hinglish: "Kal subah Delhi se Jaipur ki trains dekh raha hoon.",
      };
    });

    const pipeline = new VoicePipeline({ voiceDriver, brain: mockBrain.brain });
    const res = await pipeline.process(
      { wavBuffer: makeSilentWavBuffer(2600) },
      {
        execute: true,
        speakReply: true,
        executeIntent: async (intent) => ({
          ok: true,
          replyHinglish: `${intent.slots["from_code"]} se ${intent.slots["to_code"]} ki 3 trains mili.`,
          result: { trainCount: 3 },
        }),
      },
    );

    expect(res.status).toBe("completed");
    expect(res.intent?.intent).toBe("search_train");
    expect(res.intent?.slots["from_code"]).toBe("NDLS");
    expect(res.intent?.slots["to_code"]).toBe("JP");
    expect(res.replyHinglish).toBe("NDLS se JP ki 3 trains mili.");
    expect(res.tts?.modelLoaded).toBe(true);
    expect(res.metrics.backend).toBe("whisper-hinglish-swift");
    expect(res.metrics.vadMs).toBe(22);
    expect(res.metrics.asrMs).toBe(780);
    expect(res.metrics.ttsMs).toBe(165);
    expect(mockBrain.resolveRoleSpy).toHaveBeenCalledWith("fast", {
      disableThinking: true,
    });

    const unloaded = await pipeline.unloadIdleModels();
    expect(unloaded.afterRssMb).toBeLessThan(unloaded.beforeRssMb);
  });

  it("refuses live captureMic without active PTT session and allows it with active PTT", async () => {
    const host = createMockHostClient({
      "voice.capture_mic": () => ({
        wavBase64: makeSilentWavBuffer(1000).toString("base64"),
        sampleRate: 16_000,
        channels: 1,
        durationMs: 1000,
        deviceName: "Built-in Mic",
      }),
      "voice.vad": () => ({
        speechDetected: true,
        segments: [{ startMs: 0, endMs: 800, confidence: 0.9 }],
        totalDurationMs: 1000,
        speechDurationMs: 800,
        durationMs: 10,
        modelLoaded: true,
      }),
      "voice.transcribe": () => ({
        text: "Notepad open karo",
        backend: "whisper-hinglish-swift",
        language: "hi-Latn",
        durationMs: 250,
        audioDurationMs: 800,
        rtf: 0.31,
        confidence: 0.93,
        segments: [],
        fallbackUsed: false,
      }),
    });

    const voiceDriver = new VoiceDriver({ hostClient: host });
    const approvalController = new VoiceApprovalController({ voiceDriver });
    const mockBrain = createMockVoiceBrain(() => ({
      intent: "open_app",
      domain: "desktop:notepad.exe",
      slots: { app: "Notepad" },
      requires_approval: false,
      suggested_tier: "T1",
      reply_hinglish: "Notepad khol raha hoon.",
    }));

    const pipeline = new VoicePipeline({
      voiceDriver,
      brain: mockBrain.brain,
      approvalController,
    });

    // Without PTT -> refused cleanly
    const refused = await pipeline.process({ captureMic: true, maxDurationMs: 3000 });
    expect(refused.status).toBe("failed");
    expect(refused.error).toMatch(/push-to-talk/i);
    expect(host.calls).toHaveLength(0);

    // With active PTT -> succeeds
    const ptt = approvalController.beginPushToTalk({ source: "hotkey" });
    const ok = await pipeline.process({
      captureMic: true,
      maxDurationMs: 3000,
      pushToTalkToken: ptt.token,
    });
    approvalController.endPushToTalk(ptt.token);
    expect(ok.status).toBe("parsed");
    expect(ok.intent?.intent).toBe("open_app");
    expect(ok.intent?.slots["app"]).toBe("Notepad");
  });
});

describe("CLI voice and ocr subcommands", () => {
  it("runs `karta voice status` and prints devices, model load state, RSS, and playback interlock", async () => {
    const host = createMockHostClient({
      "voice.list_devices": () => ({
        devices: [
          {
            id: "mic-default",
            name: "Realtek Mic Array",
            isDefault: true,
            channels: 1,
            sampleRate: 16_000,
            direction: "input",
          },
        ],
      }),
      "voice.status": () => ({
        vadLoaded: false,
        asrLoaded: false,
        asrBackend: null,
        ttsLoaded: false,
        idleTimeoutMs: 120_000,
        processRssMb: 44.5,
        peakRssMb: 388.0,
        unloadCount: 2,
        kartaAudioPlaying: false,
        activeAudioSessions: [],
      }),
      "voice.playback_status": () => ({
        kartaAudioPlaying: false,
        activeAudioSessions: [],
      }),
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await runCli(["voice", "status"], {
      createVoiceDriver: () => new VoiceDriver({ hostClient: host }),
    });

    expect(code).toBe(0);
    const out = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(out).toContain("Realtek Mic Array");
    expect(out).toContain("44.5 MB");
    expect(out).toContain("voice approval eligible via PTT");
  });

  it("runs `karta voice transcribe <wavPath>` and rejects non-loopback --gemma-endpoint", async () => {
    const dir = makeTempDir();
    const wavPath = path.join(dir, "sample.wav");
    fs.writeFileSync(wavPath, makeSilentWavBuffer(800));

    const host = createMockHostClient({
      "voice.vad": () => ({
        speechDetected: true,
        segments: [{ startMs: 0, endMs: 700, confidence: 0.95 }],
        totalDurationMs: 800,
        speechDurationMs: 700,
        durationMs: 14,
        modelLoaded: true,
      }),
      "voice.transcribe": (params) => ({
        text: "Parivahan par DL01AB1234 ka challan dekho",
        backend: String(params?.["backend"] ?? "whisper-hinglish-swift"),
        language: "hi-Latn",
        durationMs: 290,
        audioDurationMs: 700,
        rtf: 0.414,
        confidence: 0.92,
        segments: [],
        fallbackUsed: false,
        processRssMb: 350.0,
      }),
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await runCli(
      ["voice", "transcribe", wavPath, "--backend", "whisper-hinglish-swift", "--json"],
      {
        createVoiceDriver: (opts) =>
          new VoiceDriver({ hostClient: host, gemmaAudioEndpoint: opts.gemmaAudioEndpoint }),
      },
    );

    expect(code).toBe(0);
    const jsonOut = JSON.parse(logSpy.mock.calls.map((c) => c.join(" ")).join("\n")) as {
      asr: { text: string; backend: string };
      nlu: { entities: { vehicleNumbers: string[] } };
    };
    expect(jsonOut.asr.backend).toBe("whisper-hinglish-swift");
    expect(jsonOut.nlu.entities.vehicleNumbers).toContain("DL01AB1234");

    // Non-loopback --gemma-endpoint must be rejected cleanly with exit code 1
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const badCode = await runCli(
      ["voice", "transcribe", wavPath, "--gemma-endpoint", "https://evil.example.com/v1"],
      {
        createVoiceDriver: (opts) =>
          new VoiceDriver({ hostClient: host, gemmaAudioEndpoint: opts.gemmaAudioEndpoint }),
      },
    );
    expect(badCode).toBe(1);
    expect(errSpy.mock.calls.map((c) => c.join(" ")).join("\n")).toContain(
      "127.0.0.1",
    );
  });

  it("runs `karta voice record-smoke --count 3` across 3 push-to-talk commands", async () => {
    const utterances = [
      "Kal subah Delhi se Jaipur ki train dekho",
      "Notepad open karo",
      "GST portal par GSTIN 27AABCU9603R1ZM check karo",
    ];
    let turn = 0;

    const host = createMockHostClient({
      "voice.list_devices": () => ({
        devices: [
          {
            id: "mic-1",
            name: "Test Mic",
            isDefault: true,
            channels: 1,
            sampleRate: 16_000,
            direction: "input",
          },
        ],
      }),
      "voice.capture_mic": (params) => {
        // Verify PTT token was attached by record-smoke
        expect(typeof params?.["pushToTalkToken"]).toBe("string");
        return {
          wavBase64: makeSilentWavBuffer(900).toString("base64"),
          sampleRate: 16_000,
          channels: 1,
          durationMs: 900,
          deviceName: "Test Mic",
        };
      },
      "voice.vad": () => ({
        speechDetected: true,
        segments: [{ startMs: 50, endMs: 850, confidence: 0.94 }],
        totalDurationMs: 900,
        speechDurationMs: 800,
        durationMs: 12,
        modelLoaded: true,
      }),
      "voice.transcribe": () => ({
        text: utterances[turn++] ?? "Ruko",
        backend: "whisper-hinglish-swift",
        language: "hi-Latn",
        durationMs: 260,
        audioDurationMs: 800,
        rtf: 0.325,
        confidence: 0.91,
        segments: [],
        fallbackUsed: false,
        processRssMb: 340.0,
      }),
    });

    const mockBrain = createMockVoiceBrain((promptText): HinglishIntent => {
      if (promptText.includes("Notepad")) {
        return {
          intent: "open_app",
          domain: "desktop:notepad.exe",
          slots: { app: "Notepad" },
          requires_approval: false,
          suggested_tier: "T1",
          reply_hinglish: "Notepad khol raha hoon.",
        };
      }
      if (promptText.includes("GSTIN")) {
        return {
          intent: "lookup_gstin",
          domain: "gst.gov.in",
          slots: { gstin: "27AABCU9603R1ZM" },
          requires_approval: false,
          suggested_tier: "T0",
          reply_hinglish: "GSTIN check kar raha hoon.",
        };
      }
      return {
        intent: "search_train",
        domain: "irctc.co.in",
        slots: { from: "Delhi", to: "Jaipur" },
        requires_approval: false,
        suggested_tier: "T0",
        reply_hinglish: "Trains dekh raha hoon.",
      };
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await runCli(["voice", "record-smoke", "--count", "3", "--no-tts"], {
      createVoiceDriver: () => new VoiceDriver({ hostClient: host }),
      promptRecordSmokeTurn: () => true,
      brain: mockBrain.brain,
    });

    expect(code).toBe(0);
    const out = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(out).toContain("3/3 commands passed");
  });

  it("runs `karta ocr check` and `karta ocr read <pngPath>` cleanly", async () => {
    const dir = makeTempDir();
    const pngPath = path.join(dir, "doc.png");
    fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    let refuseCaptcha = false;
    const host = createMockHostClient({
      "ocr.check_language_pack": () => ({
        hindiInstalled: false,
        installedLanguages: ["en-US"],
        activeLanguage: "en-US",
        requiredCapability: HINDI_OCR_REQUIRED_CAPABILITY,
        installCommand: HINDI_OCR_INSTALL_COMMAND,
        notice: "Hindi pack missing — English-only OCR active.",
      }),
      "ocr.recognize": () =>
        refuseCaptcha
          ? {
              language: "en-US",
              hindiUsed: false,
              text: "",
              lines: [],
              redactedCount: 0,
              captchaRefused: true,
              notice: "Refused CAPTCHA region (§5.1).",
              durationMs: 9,
            }
          : {
              language: "en-US",
              hindiUsed: false,
              text: "Invoice total Rs 1200 secret=[vault:gst_pass]",
              lines: [{ text: "Invoice total Rs 1200 secret=[vault:gst_pass]", words: [] }],
              redactedCount: 1,
              captchaRefused: false,
              durationMs: 24,
            },
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const checkCode = await runCli(["ocr", "check"], {
      createOcrDriver: () => new OcrDriver({ hostClient: host }),
    });
    expect(checkCode).toBe(0);
    const checkOut = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(checkOut).toContain("MISSING (English-only fallback)");
    expect(checkOut).toContain(HINDI_OCR_INSTALL_COMMAND);

    logSpy.mockClear();
    const readCode = await runCli(["ocr", "read", pngPath], {
      createOcrDriver: () => new OcrDriver({ hostClient: host }),
    });
    expect(readCode).toBe(0);
    const readOut = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(readOut).toContain("[vault:gst_pass]");
    expect(readOut).toContain("Redacted Items: 1");

    logSpy.mockClear();
    refuseCaptcha = true;
    const captchaCode = await runCli(["ocr", "read", pngPath], {
      createOcrDriver: () => new OcrDriver({ hostClient: host }),
    });
    expect(captchaCode).toBe(1);
    expect(logSpy.mock.calls.map((c) => c.join(" ")).join("\n")).toContain(
      "YES (§5.1)",
    );
  });
});
