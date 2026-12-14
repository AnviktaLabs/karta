import fs from "node:fs/promises";
import path from "node:path";
import {
  AsrBackendSchema,
  AsrTranscriptionResultSchema,
  AudioPlaybackStatusSchema,
  DEFAULT_VOICE_IDLE_TIMEOUT_MS,
  TtsSynthesisResultSchema,
  VadResultSchema,
  VoiceCaptureResultSchema,
  VoiceDeviceInfoSchema,
  VoiceResourceStatusSchema,
  VoiceUnloadComponentSchema,
  VoiceUnloadResultSchema,
  type AsrBackend,
  type AsrTranscriptionResult,
  type AudioPlaybackStatus,
  type NativeHostHealth,
  type TtsSynthesisResult,
  type VadResult,
  type VoiceCaptureResult,
  type VoiceDeviceDirection,
  type VoiceDeviceInfo,
  type VoiceResourceStatus,
  type VoiceUnloadComponent,
  type VoiceUnloadResult,
} from "@anvikta-labs/karta-shared";
import {
  NativeHostClient,
  type NativeHostClientOptions,
} from "./native-host-client.js";

// ============================================================================
// Constants & Errors (§2.4, §2.5, §3)
// ============================================================================

export const DEFAULT_ASR_BACKEND: AsrBackend = "whisper-hinglish-swift";
export const DEFAULT_GEMMA_AUDIO_MODEL = "gemma-4-e2b-it";
export const DEFAULT_GEMMA_AUDIO_TIMEOUT_MS = 120_000;
export const DEFAULT_ASR_FALLBACK_CONFIDENCE_THRESHOLD = 0.55;
export const DEFAULT_VOICE_RPC_TIMEOUT_MS = 60_000;

const GEMMA_AUDIO_TRANSCRIBE_PROMPT =
  "Transcribe the spoken Hindi, Hinglish, or English audio verbatim in Romanized Hinglish. " +
  "Preserve English UI/portal terms, acronyms, and codes verbatim (e.g. IRCTC, GSTIN, DigiLocker, Parivahan, UMANG, Notepad, PDF). " +
  "Output ONLY the exact transcript text with no explanation, quotes, or prefixes.";

/**
 * Thrown whenever `gemmaAudioEndpoint` violates the strict `127.0.0.1` loopback guard (§2.4).
 * Never silently bypassed or swallowed into a fallback.
 */
export class GemmaAudioLoopbackError extends Error {
  readonly url: string;
  readonly hostname: string;

  constructor(url: string, hostname: string) {
    super(
      `Blocked non-loopback gemma-4-e2b-audio endpoint "${url}" (host="${hostname || "invalid"}"). ` +
        "Standard-tier local asr_fallback strictly requires 127.0.0.1 loopback only (§2.4).",
    );
    this.name = "GemmaAudioLoopbackError";
    this.url = url;
    this.hostname = hostname;
  }
}

/**
 * Validates and normalizes a Standard-tier local `gemma-4-e2b-audio` `llama-server`
 * endpoint to `http://127.0.0.1:<port>/v1/chat/completions`.
 * Strictly enforces `127.0.0.1` only (blocks remote hosts, LAN IPs, `0.0.0.0`,
 * DNS hostnames including `localhost`, credentials, and non-HTTP schemes).
 */
export function normalizeStrictGemmaAudioEndpoint(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || !URL.canParse(trimmed)) {
    throw new GemmaAudioLoopbackError(rawUrl, "");
  }

  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new GemmaAudioLoopbackError(rawUrl, parsed.hostname);
  }
  if (parsed.hostname !== "127.0.0.1") {
    throw new GemmaAudioLoopbackError(rawUrl, parsed.hostname);
  }
  if (parsed.username || parsed.password) {
    throw new GemmaAudioLoopbackError(rawUrl, parsed.hostname);
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath.endsWith("/v1/chat/completions")) {
    return `${parsed.origin}${cleanPath}`;
  }
  if (cleanPath.endsWith("/v1")) {
    return `${parsed.origin}${cleanPath}/chat/completions`;
  }
  return `${parsed.origin}${cleanPath}/v1/chat/completions`;
}

// ============================================================================
// WAV & Audio Payload Helpers
// ============================================================================

export type VoiceAudioInput =
  | { wavPath: string }
  | { wavBase64: string }
  | { wavBuffer: Buffer | Uint8Array }
  | { pcm16Base64: string; sampleRate?: number; channels?: number }
  | { pcm16Buffer: Buffer | Uint8Array; sampleRate?: number; channels?: number };

/**
 * Wraps raw signed 16-bit little-endian PCM bytes in a standard 44-byte RIFF/WAVE header.
 */
export function encodePcm16ToWavBuffer(
  pcmBytes: Buffer | Uint8Array,
  sampleRate = 16_000,
  channels = 1,
): Buffer {
  const pcm = Buffer.isBuffer(pcmBytes) ? pcmBytes : Buffer.from(pcmBytes);
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format tag
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

/**
 * Parses duration in milliseconds from a RIFF/WAVE buffer without external tools.
 */
export function parseWavDurationMs(wavBuffer: Buffer | Uint8Array): number {
  const buf = Buffer.isBuffer(wavBuffer) ? wavBuffer : Buffer.from(wavBuffer);
  if (buf.length < 44) return 0;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return 0;
  }

  let offset = 12;
  let byteRate = 0;
  let dataBytes = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;

    if (chunkId === "fmt " && dataOffset + 16 <= buf.length) {
      byteRate = buf.readUInt32LE(dataOffset + 8);
    } else if (chunkId === "data") {
      dataBytes = Math.min(chunkSize, Math.max(0, buf.length - dataOffset));
      if (byteRate > 0) break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    if (paddedSize <= 0 && chunkSize !== 0) break;
    offset = dataOffset + paddedSize;
  }

  if (byteRate <= 0 || dataBytes <= 0) return 0;
  return Math.round((dataBytes / byteRate) * 1000);
}

function buildHostAudioParams(input: VoiceAudioInput): Record<string, unknown> {
  if ("wavPath" in input) {
    return { wavPath: path.resolve(input.wavPath) };
  }
  if ("wavBase64" in input) {
    return { wavBase64: input.wavBase64 };
  }
  if ("wavBuffer" in input) {
    const buf = Buffer.isBuffer(input.wavBuffer)
      ? input.wavBuffer
      : Buffer.from(input.wavBuffer);
    return { wavBase64: buf.toString("base64") };
  }
  if ("pcm16Base64" in input) {
    const pcm = Buffer.from(input.pcm16Base64, "base64");
    const wav = encodePcm16ToWavBuffer(
      pcm,
      input.sampleRate ?? 16_000,
      input.channels ?? 1,
    );
    return { wavBase64: wav.toString("base64") };
  }
  const wav = encodePcm16ToWavBuffer(
    input.pcm16Buffer,
    input.sampleRate ?? 16_000,
    input.channels ?? 1,
  );
  return { wavBase64: wav.toString("base64") };
}

async function resolveInputToWavBuffer(input: VoiceAudioInput): Promise<Buffer> {
  if ("wavPath" in input) {
    return fs.readFile(path.resolve(input.wavPath));
  }
  if ("wavBase64" in input) {
    return Buffer.from(input.wavBase64, "base64");
  }
  if ("wavBuffer" in input) {
    return Buffer.isBuffer(input.wavBuffer)
      ? input.wavBuffer
      : Buffer.from(input.wavBuffer);
  }
  if ("pcm16Base64" in input) {
    return encodePcm16ToWavBuffer(
      Buffer.from(input.pcm16Base64, "base64"),
      input.sampleRate ?? 16_000,
      input.channels ?? 1,
    );
  }
  return encodePcm16ToWavBuffer(
    input.pcm16Buffer,
    input.sampleRate ?? 16_000,
    input.channels ?? 1,
  );
}

function cleanGemmaTranscript(rawText: string): string {
  let cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\|thought\|>[\s\S]*?<\|\/thought\|>/gi, "")
    .trim();
  if (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// ============================================================================
// Interfaces & Options
// ============================================================================

export interface VoiceHostClientLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  call<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<TResult>;
  getHealth?(): NativeHostHealth;
}

export type VoiceFetchLike = typeof fetch;

export interface VoiceDriverOptions extends NativeHostClientOptions {
  /** Pre-configured `NativeHostClient` (or mock RPC client). Created automatically if omitted. */
  hostClient?: VoiceHostClientLike;
  /** Default ASR backend on `karta-native-host.exe` (default: `"whisper-hinglish-swift"`). */
  defaultAsrBackend?: AsrBackend;
  /**
   * Standard-tier local `gemma-4-e2b-audio` `llama-server` loopback endpoint
   * (e.g. `http://127.0.0.1:8089` or `http://127.0.0.1:8089/v1`).
   * Strictly validated to `127.0.0.1` only (§2.4).
   */
  gemmaAudioEndpoint?: string;
  /** Model identifier sent to `gemma-4-e2b-audio` `/v1/chat/completions` (default: `"gemma-4-e2b-it"`). */
  gemmaAudioModel?: string;
  /** Optional API key header for local loopback `llama-server` if configured. */
  gemmaAudioApiKey?: string;
  /** Request timeout for `gemma-4-e2b-audio` fallback in ms (default: 120000). */
  gemmaAudioTimeoutMs?: number;
  /** Enables automatic escalation from Lite ASR to `gemma-4-e2b-audio` when confidence is low. */
  asrFallbackEnabled?: boolean;
  /** Confidence threshold below which Lite ASR escalates to Standard `gemma-4-e2b-audio` (default: 0.55). */
  asrFallbackConfidenceThreshold?: number;
  /** Custom `fetch` implementation for testing loopback Gemma audio requests. */
  fetchImpl?: VoiceFetchLike;
}

export interface VoiceConfigureOptions {
  idleTimeoutMs?: number;
  defaultAsrBackend?: AsrBackend;
  modelsDir?: string;
  monitoredPids?: readonly number[];
  vadThreshold?: number;
  threads?: number;
  /** Client-side Standard-tier loopback endpoint update (`null` clears it). */
  gemmaAudioEndpoint?: string | null;
  gemmaAudioModel?: string;
  gemmaAudioTimeoutMs?: number;
  asrFallbackEnabled?: boolean;
  asrFallbackConfidenceThreshold?: number;
}

export interface VoiceCaptureOptions {
  maxDurationMs?: number;
  sampleRate?: number;
  deviceId?: string;
  deviceName?: string;
  silenceStopMs?: number;
  pushToTalkToken?: string;
  timeoutMs?: number;
}

export interface VoiceVadOptions {
  threshold?: number;
  minSpeechMs?: number;
  minSilenceMs?: number;
  trimSilence?: boolean;
  timeoutMs?: number;
}

export interface VoiceTranscribeOptions {
  backend?: AsrBackend;
  language?: string;
  threads?: number;
  audioCtx?: number;
  /** Override driver-level `asrFallbackEnabled` for this transcription call. */
  asrFallbackEnabled?: boolean;
  /** Override confidence threshold for escalating to `gemma-4-e2b-audio`. */
  asrFallbackConfidenceThreshold?: number;
  /**
   * When `backend === "gemma-4-e2b-audio"` and the local Standard endpoint is not running,
   * gracefully fall back to Lite `whisper-hinglish-swift` (default: `true`).
   */
  allowLiteFallback?: boolean;
  /** Optional audio duration hint (ms) used for RTF calculation when calling Gemma audio directly. */
  audioDurationMsHint?: number;
  timeoutMs?: number;
}

export interface VoiceSpeakOptions {
  /** Play synthesized WAV via WASAPI output device (default: `false` for headless/eval safety). */
  play?: boolean;
  speed?: number;
  voice?: string;
  outputPath?: string;
  timeoutMs?: number;
}

// ============================================================================
// VoiceDriver (§2.4, §2.5, §3)
// ============================================================================

/**
 * TypeScript driver for Karta's native Windows voice stack (`karta-native-host.exe`):
 * - WASAPI mic enumeration & capture (`voice.list_devices`, `voice.capture_mic`)
 * - Silero VAD via ONNX Runtime (`voice.vad`)
 * - Lite ASR (`whisper-hinglish-swift`) & optional pure-ONNX (`indicconformer-hi-onnx`) (`voice.transcribe`)
 * - Standard-tier loopback `gemma-4-e2b-audio` `asr_fallback` over `/v1/chat/completions` (§2.4)
 * - ONNX TTS confirmation synthesis (`voice.speak`)
 * - WASAPI playback interlock telemetry (`voice.playback_status`)
 * - On-demand load/unload lifecycle (`voice.status`, `voice.configure`, `voice.unload`)
 */
export class VoiceDriver {
  private readonly hostClient: VoiceHostClientLike;
  private readonly ownsHostClient: boolean;
  private readonly fetchImpl: VoiceFetchLike;

  private defaultAsrBackend: AsrBackend;
  private gemmaAudioEndpoint?: string;
  private gemmaAudioModel: string;
  private gemmaAudioApiKey?: string;
  private gemmaAudioTimeoutMs: number;
  private asrFallbackEnabled: boolean;
  private asrFallbackConfidenceThreshold: number;

  constructor(options: VoiceDriverOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultAsrBackend = options.defaultAsrBackend ?? DEFAULT_ASR_BACKEND;
    this.gemmaAudioModel = options.gemmaAudioModel ?? DEFAULT_GEMMA_AUDIO_MODEL;
    this.gemmaAudioApiKey = options.gemmaAudioApiKey;
    this.gemmaAudioTimeoutMs =
      options.gemmaAudioTimeoutMs ?? DEFAULT_GEMMA_AUDIO_TIMEOUT_MS;
    this.asrFallbackConfidenceThreshold =
      options.asrFallbackConfidenceThreshold ??
      DEFAULT_ASR_FALLBACK_CONFIDENCE_THRESHOLD;

    if (options.gemmaAudioEndpoint !== undefined) {
      this.gemmaAudioEndpoint = normalizeStrictGemmaAudioEndpoint(
        options.gemmaAudioEndpoint,
      );
    }
    this.asrFallbackEnabled =
      options.asrFallbackEnabled ?? Boolean(this.gemmaAudioEndpoint);

    if (options.hostClient) {
      this.hostClient = options.hostClient;
      this.ownsHostClient = false;
    } else {
      this.hostClient = new NativeHostClient({
        ...options,
        requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_VOICE_RPC_TIMEOUT_MS,
      });
      this.ownsHostClient = true;
    }
  }

  async start(): Promise<void> {
    await this.hostClient.start();
  }

  async stop(): Promise<void> {
    if (this.ownsHostClient) {
      await this.hostClient.stop();
    }
  }

  getHostClient(): VoiceHostClientLike {
    return this.hostClient;
  }

  getHostHealth(): NativeHostHealth | undefined {
    return this.hostClient.getHealth?.();
  }

  getGemmaAudioEndpoint(): string | undefined {
    return this.gemmaAudioEndpoint;
  }

  isAsrFallbackEnabled(): boolean {
    return this.asrFallbackEnabled && Boolean(this.gemmaAudioEndpoint);
  }

  /**
   * Updates the Standard-tier local `gemma-4-e2b-audio` endpoint with strict
   * `127.0.0.1` loopback validation. Pass `null` to disable.
   */
  setGemmaAudioEndpoint(endpoint: string | null): void {
    if (endpoint === null) {
      this.gemmaAudioEndpoint = undefined;
      return;
    }
    this.gemmaAudioEndpoint = normalizeStrictGemmaAudioEndpoint(endpoint);
  }

  async listDevices(opts?: {
    direction?: VoiceDeviceDirection;
    timeoutMs?: number;
  }): Promise<VoiceDeviceInfo[]> {
    const raw = await this.hostClient.call<
      VoiceDeviceInfo[] | { devices?: VoiceDeviceInfo[] }
    >(
      "voice.list_devices",
      opts?.direction ? { direction: opts.direction } : undefined,
      opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined,
    );
    const list = Array.isArray(raw) ? raw : (raw?.devices ?? []);
    return list.map((d) => VoiceDeviceInfoSchema.parse(d));
  }

  async getStatus(opts?: {
    monitoredPids?: readonly number[];
    timeoutMs?: number;
  }): Promise<VoiceResourceStatus> {
    const raw = await this.hostClient.call<Record<string, unknown>>(
      "voice.status",
      opts?.monitoredPids
        ? { monitoredPids: [...opts.monitoredPids] }
        : undefined,
      opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined,
    );
    return this.parseResourceStatus(raw);
  }

  async configure(
    opts: VoiceConfigureOptions,
    rpcOpts?: { timeoutMs?: number },
  ): Promise<VoiceResourceStatus> {
    // Validate strict loopback eagerly BEFORE any state mutation or RPC call.
    if (opts.gemmaAudioEndpoint !== undefined) {
      this.setGemmaAudioEndpoint(opts.gemmaAudioEndpoint);
    }
    if (opts.defaultAsrBackend !== undefined) {
      this.defaultAsrBackend = AsrBackendSchema.parse(opts.defaultAsrBackend);
    }
    if (opts.gemmaAudioModel !== undefined) {
      this.gemmaAudioModel = opts.gemmaAudioModel;
    }
    if (opts.gemmaAudioTimeoutMs !== undefined) {
      this.gemmaAudioTimeoutMs = opts.gemmaAudioTimeoutMs;
    }
    if (opts.asrFallbackEnabled !== undefined) {
      this.asrFallbackEnabled = opts.asrFallbackEnabled;
    }
    if (opts.asrFallbackConfidenceThreshold !== undefined) {
      this.asrFallbackConfidenceThreshold = opts.asrFallbackConfidenceThreshold;
    }

    const hostParams: Record<string, unknown> = {
      ...(opts.idleTimeoutMs !== undefined
        ? { idleTimeoutMs: opts.idleTimeoutMs }
        : {}),
      ...(opts.defaultAsrBackend !== undefined &&
      opts.defaultAsrBackend !== "gemma-4-e2b-audio"
        ? { defaultAsrBackend: opts.defaultAsrBackend }
        : {}),
      ...(opts.modelsDir ? { modelsDir: path.resolve(opts.modelsDir) } : {}),
      ...(opts.monitoredPids
        ? { monitoredPids: [...opts.monitoredPids] }
        : {}),
      ...(opts.vadThreshold !== undefined
        ? { vadThreshold: opts.vadThreshold }
        : {}),
      ...(opts.threads !== undefined ? { threads: opts.threads } : {}),
    };

    const raw = await this.hostClient.call<Record<string, unknown>>(
      "voice.configure",
      hostParams,
      rpcOpts?.timeoutMs ? { timeoutMs: rpcOpts.timeoutMs } : undefined,
    );
    return this.parseResourceStatus(raw);
  }

  async getPlaybackStatus(opts?: {
    monitoredPids?: readonly number[];
    monitoredProcessNames?: readonly string[];
    peakThreshold?: number;
    timeoutMs?: number;
  }): Promise<AudioPlaybackStatus> {
    const params: Record<string, unknown> = {
      ...(opts?.monitoredPids ? { monitoredPids: [...opts.monitoredPids] } : {}),
      ...(opts?.monitoredProcessNames
        ? { monitoredProcessNames: [...opts.monitoredProcessNames] }
        : {}),
      ...(opts?.peakThreshold !== undefined
        ? { peakThreshold: opts.peakThreshold }
        : {}),
    };
    const raw = await this.hostClient.call<Record<string, unknown>>(
      "voice.playback_status",
      Object.keys(params).length > 0 ? params : undefined,
      opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined,
    );
    return AudioPlaybackStatusSchema.parse({
      kartaAudioPlaying: Boolean(raw?.["kartaAudioPlaying"]),
      activeAudioSessions: Array.isArray(raw?.["activeAudioSessions"])
        ? raw["activeAudioSessions"]
        : [],
      checkedAt:
        typeof raw?.["checkedAt"] === "string"
          ? raw["checkedAt"]
          : new Date().toISOString(),
      ...(Array.isArray(raw?.["monitoredPids"])
        ? { monitoredPids: raw["monitoredPids"] }
        : {}),
    });
  }

  async captureMic(
    opts: VoiceCaptureOptions = {},
  ): Promise<VoiceCaptureResult> {
    const maxDurationMs = opts.maxDurationMs ?? 6_000;
    const timeoutMs = opts.timeoutMs ?? Math.max(15_000, maxDurationMs + 10_000);
    const raw = await this.hostClient.call<Record<string, unknown>>(
      "voice.capture_mic",
      {
        maxDurationMs,
        ...(opts.sampleRate !== undefined ? { sampleRate: opts.sampleRate } : {}),
        ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
        ...(opts.deviceName ? { deviceName: opts.deviceName } : {}),
        ...(opts.silenceStopMs !== undefined
          ? { silenceStopMs: opts.silenceStopMs }
          : {}),
        ...(opts.pushToTalkToken
          ? { pushToTalkToken: opts.pushToTalkToken }
          : {}),
      },
      { timeoutMs },
    );

    return VoiceCaptureResultSchema.parse({
      wavBase64: String(raw?.["wavBase64"] ?? ""),
      sampleRate: asNumber(raw?.["sampleRate"], opts.sampleRate ?? 16_000),
      channels: asNumber(raw?.["channels"], 1),
      durationMs: asNumber(raw?.["durationMs"], 0),
      ...(typeof raw?.["deviceName"] === "string"
        ? { deviceName: raw["deviceName"] }
        : {}),
    });
  }

  async detectSpeech(
    input: VoiceAudioInput,
    opts: VoiceVadOptions = {},
  ): Promise<VadResult> {
    const startedAt = Date.now();
    const raw = await this.hostClient.call<Record<string, unknown>>(
      "voice.vad",
      {
        ...buildHostAudioParams(input),
        ...(opts.threshold !== undefined ? { threshold: opts.threshold } : {}),
        ...(opts.minSpeechMs !== undefined
          ? { minSpeechMs: opts.minSpeechMs }
          : {}),
        ...(opts.minSilenceMs !== undefined
          ? { minSilenceMs: opts.minSilenceMs }
          : {}),
        ...(opts.trimSilence !== undefined
          ? { trimSilence: opts.trimSilence }
          : {}),
      },
      { timeoutMs: opts.timeoutMs ?? 30_000 },
    );

    return VadResultSchema.parse({
      speechDetected: Boolean(raw?.["speechDetected"]),
      segments: Array.isArray(raw?.["segments"]) ? raw["segments"] : [],
      totalDurationMs: asNumber(raw?.["totalDurationMs"], 0),
      speechDurationMs: asNumber(raw?.["speechDurationMs"], 0),
      ...(typeof raw?.["trimmedWavBase64"] === "string"
        ? { trimmedWavBase64: raw["trimmedWavBase64"] }
        : {}),
      durationMs: asNumber(raw?.["durationMs"], Date.now() - startedAt),
      modelLoaded:
        typeof raw?.["modelLoaded"] === "boolean" ? raw["modelLoaded"] : true,
      processRssMb: asOptionalNumber(raw?.["processRssMb"]),
    });
  }

  /**
   * Transcribes audio via `karta-native-host.exe` (Lite `whisper-hinglish-swift` or
   * pure-ONNX `indicconformer-hi-onnx`) with optional Standard-tier `gemma-4-e2b-audio`
   * loopback fallback when confidence is low or when `backend: "gemma-4-e2b-audio"` is requested.
   */
  async transcribe(
    input: VoiceAudioInput,
    opts: VoiceTranscribeOptions = {},
  ): Promise<AsrTranscriptionResult> {
    const requestedBackend = opts.backend ?? this.defaultAsrBackend;
    AsrBackendSchema.parse(requestedBackend);

    // Direct Standard-tier Gemma 4 E2B audio request: try loopback endpoint first,
    // gracefully falling back to Lite whisper-hinglish-swift if Standard endpoint isn't running.
    if (requestedBackend === "gemma-4-e2b-audio") {
      if (this.gemmaAudioEndpoint) {
        try {
          return await this.transcribeWithGemmaAudio(input, {
            fallbackUsed: false,
            audioDurationMsHint: opts.audioDurationMsHint,
            timeoutMs: opts.timeoutMs,
          });
        } catch (err) {
          if (err instanceof GemmaAudioLoopbackError) {
            throw err;
          }
          if (opts.allowLiteFallback === false) {
            throw err;
          }
        }
      } else if (opts.allowLiteFallback === false) {
        throw new Error(
          "gemma-4-e2b-audio endpoint is not configured and allowLiteFallback is false.",
        );
      }

      const liteResult = await this.transcribeOnHost(input, {
        ...opts,
        backend: "whisper-hinglish-swift",
      });
      return AsrTranscriptionResultSchema.parse({
        ...liteResult,
        fallbackUsed: true,
      });
    }

    const primary = await this.transcribeOnHost(input, {
      ...opts,
      backend: requestedBackend,
    });

    const fallbackEnabled =
      opts.asrFallbackEnabled ?? this.asrFallbackEnabled;
    const confidenceThreshold =
      opts.asrFallbackConfidenceThreshold ??
      this.asrFallbackConfidenceThreshold;
    const needsFallback =
      fallbackEnabled &&
      Boolean(this.gemmaAudioEndpoint) &&
      (primary.confidence < confidenceThreshold ||
        primary.text.trim().length === 0);

    if (!needsFallback) {
      return primary;
    }

    try {
      const gemmaResult = await this.transcribeWithGemmaAudio(input, {
        fallbackUsed: true,
        audioDurationMsHint:
          opts.audioDurationMsHint ??
          (primary.audioDurationMs > 0 ? primary.audioDurationMs : undefined),
        timeoutMs: opts.timeoutMs,
      });
      if (gemmaResult.text.trim().length > 0) {
        return gemmaResult;
      }
      return primary;
    } catch (err) {
      if (err instanceof GemmaAudioLoopbackError) {
        throw err;
      }
      // Graceful fallback to Lite whisper-hinglish-swift when Standard endpoint isn't running.
      return primary;
    }
  }

  /**
   * Calls the Standard-tier local `gemma-4-e2b-audio` `llama-server` loopback endpoint
   * (`127.0.0.1` ONLY) via `/v1/chat/completions` with OpenAI-compatible `input_audio` WAV.
   */
  async transcribeWithGemmaAudio(
    input: VoiceAudioInput,
    opts: {
      endpoint?: string;
      model?: string;
      fallbackUsed?: boolean;
      audioDurationMsHint?: number;
      timeoutMs?: number;
    } = {},
  ): Promise<AsrTranscriptionResult> {
    const rawEndpoint = opts.endpoint ?? this.gemmaAudioEndpoint;
    if (!rawEndpoint) {
      throw new Error(
        "Standard-tier gemma-4-e2b-audio endpoint is not configured.",
      );
    }

    // Re-verify strict 127.0.0.1 loopback right before making any HTTP call.
    const url = normalizeStrictGemmaAudioEndpoint(rawEndpoint);
    const wavBuffer = await resolveInputToWavBuffer(input);
    const audioDurationMs =
      opts.audioDurationMsHint ?? parseWavDurationMs(wavBuffer);
    const b64 = wavBuffer.toString("base64");

    const payload = {
      model: opts.model ?? this.gemmaAudioModel,
      temperature: 0.0,
      max_tokens: 160,
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        {
          role: "user",
          content: [
            {
              type: "input_audio",
              input_audio: {
                data: b64,
                format: "wav",
              },
            },
            {
              type: "text",
              text: GEMMA_AUDIO_TRANSCRIBE_PROMPT,
            },
          ],
        },
      ],
    };

    const timeoutMs = opts.timeoutMs ?? this.gemmaAudioTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    const startedAt = Date.now();
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.gemmaAudioApiKey) {
        headers["Authorization"] = `Bearer ${this.gemmaAudioApiKey}`;
      }

      const response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(
          `gemma-4-e2b-audio loopback server returned HTTP ${response.status} ${response.statusText}`,
        );
      }

      const json = (await response.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const rawContent = json?.choices?.[0]?.message?.content;
      const text =
        typeof rawContent === "string" ? cleanGemmaTranscript(rawContent) : "";
      const durationMs = Math.max(1, Date.now() - startedAt);
      const rtf =
        audioDurationMs > 0
          ? Number((durationMs / audioDurationMs).toFixed(4))
          : 0;

      return AsrTranscriptionResultSchema.parse({
        text,
        backend: "gemma-4-e2b-audio",
        language: "hi-Latn",
        durationMs,
        audioDurationMs,
        rtf,
        confidence: text.length > 0 ? 0.88 : 0.0,
        segments:
          text.length > 0
            ? [
                {
                  startMs: 0,
                  endMs: audioDurationMs,
                  text,
                  confidence: 0.88,
                },
              ]
            : [],
        fallbackUsed: opts.fallbackUsed ?? true,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async transcribeOnHost(
    input: VoiceAudioInput,
    opts: VoiceTranscribeOptions & { backend: "whisper-hinglish-swift" | "indicconformer-hi-onnx" },
  ): Promise<AsrTranscriptionResult> {
    const startedAt = Date.now();
    const raw = await this.hostClient.call<Record<string, unknown>>(
      "voice.transcribe",
      {
        ...buildHostAudioParams(input),
        backend: opts.backend,
        ...(opts.language ? { language: opts.language } : {}),
        ...(opts.threads !== undefined ? { threads: opts.threads } : {}),
        ...(opts.audioCtx !== undefined ? { audioCtx: opts.audioCtx } : {}),
      },
      { timeoutMs: opts.timeoutMs ?? DEFAULT_VOICE_RPC_TIMEOUT_MS },
    );

    const durationMs = asNumber(raw?.["durationMs"], Date.now() - startedAt);
    const audioDurationMs = asNumber(
      raw?.["audioDurationMs"],
      opts.audioDurationMsHint ?? 0,
    );
    const computedRtf =
      audioDurationMs > 0 ? Number((durationMs / audioDurationMs).toFixed(4)) : 0;

    return AsrTranscriptionResultSchema.parse({
      text: typeof raw?.["text"] === "string" ? raw["text"] : "",
      backend:
        typeof raw?.["backend"] === "string" ? raw["backend"] : opts.backend,
      language:
        typeof raw?.["language"] === "string" && raw["language"].trim()
          ? raw["language"]
          : opts.backend === "indicconformer-hi-onnx"
            ? "hi-IN"
            : "hi-Latn",
      durationMs,
      audioDurationMs,
      rtf: asNumber(raw?.["rtf"], computedRtf),
      confidence: Math.min(1, Math.max(0, asNumber(raw?.["confidence"], 0.85))),
      segments: Array.isArray(raw?.["segments"]) ? raw["segments"] : [],
      fallbackUsed: Boolean(raw?.["fallbackUsed"]),
      processRssMb: asOptionalNumber(raw?.["processRssMb"]),
    });
  }

  async speak(
    text: string,
    opts: VoiceSpeakOptions = {},
  ): Promise<TtsSynthesisResult> {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error("VoiceDriver.speak requires non-empty text.");
    }
    const startedAt = Date.now();
    const raw = await this.hostClient.call<Record<string, unknown>>(
      "voice.speak",
      {
        text: trimmed,
        play: opts.play ?? false,
        ...(opts.speed !== undefined ? { speed: opts.speed } : {}),
        ...(opts.voice ? { voice: opts.voice } : {}),
        ...(opts.outputPath ? { outputPath: path.resolve(opts.outputPath) } : {}),
      },
      { timeoutMs: opts.timeoutMs ?? 45_000 },
    );

    return TtsSynthesisResultSchema.parse({
      wavBase64: typeof raw?.["wavBase64"] === "string" ? raw["wavBase64"] : "",
      sampleRate: asNumber(raw?.["sampleRate"], 22_050),
      channels: asNumber(raw?.["channels"], 1),
      durationMs: asNumber(raw?.["durationMs"], Date.now() - startedAt),
      audioDurationMs: asOptionalNumber(raw?.["audioDurationMs"]),
      backend:
        typeof raw?.["backend"] === "string" && raw["backend"].trim()
          ? raw["backend"]
          : "piper-hi-onnx",
      modelLoaded:
        typeof raw?.["modelLoaded"] === "boolean" ? raw["modelLoaded"] : true,
      played: Boolean(raw?.["played"]),
      processRssMb: asOptionalNumber(raw?.["processRssMb"]),
    });
  }

  /**
   * On-demand model unload (`voice.unload`) so idle VAD/ASR/TTS release RAM back
   * within Karta's 8 GB Lite tier memory budget (§2.5).
   */
  async unload(
    component: VoiceUnloadComponent = "all",
    opts?: { timeoutMs?: number },
  ): Promise<VoiceUnloadResult> {
    const validated = VoiceUnloadComponentSchema.parse(component);
    const raw = await this.hostClient.call<Record<string, unknown>>(
      "voice.unload",
      { component: validated },
      { timeoutMs: opts?.timeoutMs ?? 15_000 },
    );

    return VoiceUnloadResultSchema.parse({
      beforeRssMb: asNumber(raw?.["beforeRssMb"], 0),
      afterRssMb: asNumber(raw?.["afterRssMb"], 0),
      unloaded: Array.isArray(raw?.["unloaded"]) ? raw["unloaded"] : [],
      unloadCount: asOptionalNumber(raw?.["unloadCount"]),
    });
  }

  private parseResourceStatus(
    raw: Record<string, unknown> | null | undefined,
  ): VoiceResourceStatus {
    const backendRaw = raw?.["asrBackend"];
    const asrBackend =
      typeof backendRaw === "string" &&
      AsrBackendSchema.safeParse(backendRaw).success
        ? (backendRaw as AsrBackend)
        : null;

    return VoiceResourceStatusSchema.parse({
      vadLoaded: Boolean(raw?.["vadLoaded"]),
      asrLoaded: Boolean(raw?.["asrLoaded"]),
      asrBackend,
      ttsLoaded: Boolean(raw?.["ttsLoaded"]),
      idleTimeoutMs: asNumber(
        raw?.["idleTimeoutMs"],
        DEFAULT_VOICE_IDLE_TIMEOUT_MS,
      ),
      processRssMb: asNumber(raw?.["processRssMb"], 0),
      peakRssMb: asNumber(raw?.["peakRssMb"], 0),
      unloadCount: asNumber(raw?.["unloadCount"], 0),
      kartaAudioPlaying: Boolean(raw?.["kartaAudioPlaying"]),
      activeAudioSessions: Array.isArray(raw?.["activeAudioSessions"])
        ? raw["activeAudioSessions"]
        : [],
    });
  }
}
