import path from "node:path";
import {
  HINDI_OCR_INSTALL_COMMAND,
  HINDI_OCR_REQUIRED_CAPABILITY,
  OcrLanguagePackStatusSchema,
  OcrResultSchema,
  type BoundingBox,
  type NativeHostHealth,
  type OcrLanguagePackStatus,
  type OcrResult,
} from "@anvikta-labs/karta-shared";
import {
  isCaptchaOrOtpElementMeta,
  type CaptchaOrOtpTargetMeta,
} from "./handover-detector.js";
import {
  NativeHostClient,
  type NativeHostClientOptions,
} from "./native-host-client.js";
import type { VoiceHostClientLike } from "./voice-driver.js";

// ============================================================================
// Constants & §5.1 Client-Side CAPTCHA Guard
// ============================================================================

export const CAPTCHA_OCR_REFUSAL_NOTICE =
  "Refused OCR on CAPTCHA / anti-bot region (§5.1). Karta never solves or bypasses CAPTCHAs — please complete it manually.";

const CAPTCHA_CONTEXT_RE =
  /\b(captcha|recaptcha|g-recaptcha|hcaptcha|h-captcha|turnstile|cf-turnstile|arkose|funcaptcha|verify\s+you\s+are\s+human|i'?m\s+not\s+a\s+robot|security[\s_-]*code|enter\s+the\s+characters|type\s+the\s+characters|human\s+verification)\b/i;

export interface OcrCaptchaGuardInput {
  isCaptchaRegion?: boolean;
  regionLabel?: string;
  elementName?: string;
  contextText?: string;
  purpose?: string;
  targetMeta?: CaptchaOrOtpTargetMeta;
}

export interface OcrCaptchaGuardResult {
  refused: boolean;
  signal?: string;
}

/**
 * Enforces Architecture §5.1 client-side BEFORE any PNG crop is sent to `ocr.recognize`:
 * refuses CAPTCHA / anti-bot regions immediately so OCR is never invoked on them.
 */
export function checkOcrCaptchaGuard(
  opts: OcrCaptchaGuardInput = {},
): OcrCaptchaGuardResult {
  if (opts.isCaptchaRegion === true) {
    return { refused: true, signal: "isCaptchaRegion=true" };
  }

  if (opts.targetMeta) {
    const check = isCaptchaOrOtpElementMeta(opts.targetMeta);
    if (check.blocked && check.reason === "captcha") {
      return { refused: true, signal: check.signal ?? "targetMeta:captcha" };
    }
  }

  const fields: Array<[string, string | undefined]> = [
    ["regionLabel", opts.regionLabel],
    ["elementName", opts.elementName],
    ["contextText", opts.contextText],
    ["purpose", opts.purpose],
  ];

  for (const [label, value] of fields) {
    if (!value) continue;
    const match = value.match(CAPTCHA_CONTEXT_RE);
    if (match) {
      return { refused: true, signal: `${label}:${match[0]}` };
    }
  }

  return { refused: false };
}

// ============================================================================
// Types & Options
// ============================================================================

export interface OcrDriverOptions extends NativeHostClientOptions {
  /** Pre-configured `NativeHostClient` (or mock RPC client). Created automatically if omitted. */
  hostClient?: VoiceHostClientLike;
}

export type OcrRecognizeInput =
  | { pngPath: string }
  | { pngBase64: string }
  | { pngBuffer: Buffer | Uint8Array }
  | { hwnd: number }
  | { desktop: true };

export interface OcrRecognizeOptions extends OcrCaptchaGuardInput {
  /** Preferred BCP-47 language tag (e.g. `"hi-IN"` or `"en-US"`). */
  language?: string;
  /** Optional crop region within the image/window. */
  region?: BoundingBox;
  timeoutMs?: number;
}

export interface HindiOcrFirstRunCheck {
  status: OcrLanguagePackStatus;
  hindiInstalled: boolean;
  needsInstall: boolean;
  englishOnlyFallback: boolean;
  requiredCapability: typeof HINDI_OCR_REQUIRED_CAPABILITY;
  installCommand: string;
  userNotice: string;
  userNoticeHinglish: string;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function buildOcrInputParams(input: OcrRecognizeInput): Record<string, unknown> {
  if ("pngPath" in input) {
    return { pngPath: path.resolve(input.pngPath) };
  }
  if ("pngBase64" in input) {
    return { pngBase64: input.pngBase64 };
  }
  if ("pngBuffer" in input) {
    const buf = Buffer.isBuffer(input.pngBuffer)
      ? input.pngBuffer
      : Buffer.from(input.pngBuffer);
    return { pngBase64: buf.toString("base64") };
  }
  if ("hwnd" in input) {
    return { hwnd: input.hwnd };
  }
  return { desktop: true };
}

// ============================================================================
// OcrDriver (§3, §5.1, §5.2)
// ============================================================================

/**
 * TypeScript driver for Windows local OCR (`Windows.Media.Ocr` on `karta-native-host.exe`):
 * - Checks Windows Hindi OCR language pack availability (`Language.Basic~~~hi-IN`, §3)
 * - Refuses CAPTCHA regions BOTH client-side and server-side (§5.1)
 * - Preserves inside-Rust vault output redaction (`[vault:<key>]`, §5.2)
 */
export class OcrDriver {
  private readonly hostClient: VoiceHostClientLike;
  private readonly ownsHostClient: boolean;

  constructor(options: OcrDriverOptions = {}) {
    if (options.hostClient) {
      this.hostClient = options.hostClient;
      this.ownsHostClient = false;
    } else {
      this.hostClient = new NativeHostClient(options);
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

  async checkLanguagePack(opts?: {
    timeoutMs?: number;
  }): Promise<OcrLanguagePackStatus> {
    const raw = await this.hostClient.call<Record<string, unknown>>(
      "ocr.check_language_pack",
      undefined,
      opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined,
    );

    const hindiInstalled = Boolean(raw?.["hindiInstalled"]);
    const installedLanguages = Array.isArray(raw?.["installedLanguages"])
      ? raw["installedLanguages"].map((v) => String(v))
      : [];
    const activeLanguage =
      typeof raw?.["activeLanguage"] === "string" && raw["activeLanguage"].trim()
        ? raw["activeLanguage"].trim()
        : hindiInstalled
          ? "hi-IN"
          : (installedLanguages[0] ?? "en-US");
    const installCommand =
      typeof raw?.["installCommand"] === "string" && raw["installCommand"].trim()
        ? raw["installCommand"].trim()
        : HINDI_OCR_INSTALL_COMMAND;
    const notice =
      typeof raw?.["notice"] === "string" && raw["notice"].trim()
        ? raw["notice"].trim()
        : hindiInstalled
          ? "Hindi (hi-IN) Windows OCR language pack is installed and active."
          : `Hindi OCR language pack (${HINDI_OCR_REQUIRED_CAPABILITY}) is not installed. OCR will run English-only (${activeLanguage}). Install via Administrator PowerShell: ${installCommand}`;

    return OcrLanguagePackStatusSchema.parse({
      hindiInstalled,
      installedLanguages,
      activeLanguage,
      requiredCapability: HINDI_OCR_REQUIRED_CAPABILITY,
      installCommand,
      notice,
    });
  }

  /**
   * First-run Hindi OCR pack check (§3): returns structured availability status,
   * user-facing notice (English + Hinglish), and the exact PowerShell install command
   * (`Add-WindowsCapability -Online -Name Language.Basic~~~hi-IN`) when missing.
   */
  async checkHindiOcrFirstRun(opts?: {
    timeoutMs?: number;
  }): Promise<HindiOcrFirstRunCheck> {
    const status = await this.checkLanguagePack(opts);
    const installCommand = status.installCommand || HINDI_OCR_INSTALL_COMMAND;

    if (status.hindiInstalled) {
      return {
        status,
        hindiInstalled: true,
        needsInstall: false,
        englishOnlyFallback: false,
        requiredCapability: HINDI_OCR_REQUIRED_CAPABILITY,
        installCommand,
        userNotice:
          status.notice ||
          "Hindi (hi-IN) Windows OCR language pack is installed and ready.",
        userNoticeHinglish:
          "Windows Hindi OCR pack (hi-IN) installed hai — Hindi aur English dono OCR kaam karenge.",
      };
    }

    const userNotice =
      status.notice ||
      `Hindi OCR language pack (${HINDI_OCR_REQUIRED_CAPABILITY}) is not installed on this Windows PC. ` +
        `OCR will fall back to English-only (${status.activeLanguage}). ` +
        `To enable Hindi OCR, run in Administrator PowerShell: ${installCommand}`;

    const userNoticeHinglish =
      `Is Windows PC par Hindi OCR language pack (${HINDI_OCR_REQUIRED_CAPABILITY}) install nahi hai — ` +
      `abhi OCR sirf English (${status.activeLanguage}) me chalega. ` +
      `Hindi OCR ke liye Administrator PowerShell me chalayein: ${installCommand}`;

    return {
      status,
      hindiInstalled: false,
      needsInstall: true,
      englishOnlyFallback: true,
      requiredCapability: HINDI_OCR_REQUIRED_CAPABILITY,
      installCommand,
      userNotice,
      userNoticeHinglish,
    };
  }

  /**
   * Runs local `Windows.Media.Ocr` on a PNG path/buffer/base64 or live window `hwnd`.
   * Enforces §5.1 CAPTCHA refusal client-side BEFORE calling RPC AND propagates
   * `captchaRefused: true` (always scrubbing `text` and `lines`) from the host.
   */
  async recognize(
    input: OcrRecognizeInput,
    opts: OcrRecognizeOptions = {},
  ): Promise<OcrResult> {
    const guard = checkOcrCaptchaGuard(opts);
    if (guard.refused) {
      return OcrResultSchema.parse({
        language: opts.language ?? "en-US",
        hindiUsed: false,
        text: "",
        lines: [],
        redactedCount: 0,
        captchaRefused: true,
        notice: `${CAPTCHA_OCR_REFUSAL_NOTICE} (blocked client-side: ${guard.signal})`,
        durationMs: 0,
      });
    }

    const startedAt = Date.now();
    const raw = await this.hostClient.call<Record<string, unknown>>(
      "ocr.recognize",
      {
        ...buildOcrInputParams(input),
        ...(opts.language ? { language: opts.language } : {}),
        ...(opts.region
          ? {
              region: {
                x: Math.round(opts.region.x),
                y: Math.round(opts.region.y),
                width: Math.round(opts.region.width),
                height: Math.round(opts.region.height),
              },
            }
          : {}),
        ...(opts.regionLabel ? { regionLabel: opts.regionLabel } : {}),
        isCaptchaRegion: false,
      },
      { timeoutMs: opts.timeoutMs ?? 20_000 },
    );

    const captchaRefused = Boolean(raw?.["captchaRefused"]);
    const language =
      typeof raw?.["language"] === "string" && raw["language"].trim()
        ? raw["language"].trim()
        : (opts.language ?? "en-US");

    // Defense-in-depth: if host flagged CAPTCHA refusal, NEVER return OCR text/lines.
    if (captchaRefused) {
      return OcrResultSchema.parse({
        language,
        hindiUsed: false,
        text: "",
        lines: [],
        redactedCount: asNumber(raw?.["redactedCount"], 0),
        captchaRefused: true,
        notice:
          typeof raw?.["notice"] === "string" && raw["notice"].trim()
            ? raw["notice"].trim()
            : CAPTCHA_OCR_REFUSAL_NOTICE,
        durationMs: asNumber(raw?.["durationMs"], Date.now() - startedAt),
      });
    }

    return OcrResultSchema.parse({
      language,
      hindiUsed:
        typeof raw?.["hindiUsed"] === "boolean"
          ? raw["hindiUsed"]
          : language.toLowerCase().startsWith("hi"),
      text: typeof raw?.["text"] === "string" ? raw["text"] : "",
      lines: Array.isArray(raw?.["lines"]) ? raw["lines"] : [],
      redactedCount: asNumber(raw?.["redactedCount"], 0),
      captchaRefused: false,
      ...(typeof raw?.["notice"] === "string" && raw["notice"].trim()
        ? { notice: raw["notice"].trim() }
        : {}),
      durationMs: asNumber(raw?.["durationMs"], Date.now() - startedAt),
    });
  }
}
