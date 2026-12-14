import { generateText, NoObjectGeneratedError, Output } from "ai";
import { z } from "zod";
import {
  HinglishIntentNameSchema,
  HinglishIntentSchema,
  SafetyTierSchema,
  VoicePipelineResultSchema,
  type AgentRunMode,
  type ApprovalHandler,
  type AsrBackend,
  type AsrTranscriptionResult,
  type BrowserDriver,
  type ClarifyHandler,
  type HandoverHandler,
  type HinglishIntent,
  type HinglishIntentName,
  type NormalizedHinglishCommand,
  type SafetyTier,
  type TtsSynthesisResult,
  type VadResult,
  type VoicePipelineResult,
  type VoicePipelineStatus,
  type VoiceUnloadComponent,
  type VoiceUnloadResult,
} from "@anvikta-labs/karta-shared";
import type { KartaBrain, RoleResolution } from "@anvikta-labs/karta-brain";
import type {
  DesktopDriver,
  VoiceAudioInput,
  VoiceDriver,
} from "@anvikta-labs/karta-drivers";
import {
  isKillSwitchPhrase,
  normalizeAndExtractHinglishCommand,
  resolveIndianStationCode,
} from "@anvikta-labs/karta-voice-nlu";
import type { AuditLog } from "./audit-log.js";
import { runBrowserAgentTask } from "./executor.js";
import {
  createVoiceApprovalHandler,
  type VoiceApprovalController,
  type VoiceApprovalHandlerOptions,
  type VoiceKillSwitchEvent,
} from "./voice-approval.js";

const ESTIMATED_CLOUD_INR_PER_MILLION_TOKENS = 35;

const VALID_INTENTS = new Set<string>(HinglishIntentNameSchema.options);

const BROWSER_INTENTS = new Set<HinglishIntentName>([
  "search_train",
  "lookup_gstin",
  "fetch_digilocker_doc",
  "check_challan",
  "search_web",
]);

const DESKTOP_INTENTS = new Set<HinglishIntentName>([
  "open_app",
  "find_file",
  "rename_file",
  "draft_message",
]);

const INTENT_ALIASES: Readonly<Record<string, HinglishIntentName>> = {
  train: "search_train",
  book_train: "search_train",
  irctc: "search_train",
  pnr_status: "search_train",
  gst: "lookup_gstin",
  gstin: "lookup_gstin",
  gst_lookup: "lookup_gstin",
  file_gst: "lookup_gstin",
  digilocker: "fetch_digilocker_doc",
  get_document: "fetch_digilocker_doc",
  fetch_doc: "fetch_digilocker_doc",
  challan: "check_challan",
  parivahan: "check_challan",
  vahan: "check_challan",
  sarathi: "check_challan",
  launch_app: "open_app",
  start_app: "open_app",
  open_application: "open_app",
  web_search: "search_web",
  browse: "search_web",
  search: "search_web",
  umang: "search_web",
  locate_file: "find_file",
  search_file: "find_file",
  move_file: "rename_file",
  send_email: "draft_message",
  draft_email: "draft_message",
  send_message: "draft_message",
  email: "draft_message",
  ask: "clarify",
  refuse: "clarify",
  unknown: "clarify",
  cancel: "stop",
  abort: "stop",
  halt: "stop",
};

function buildVoiceIntentSystemPrompt(): string {
  return [
    "You are Karta's fast Hinglish/English voice command intent and slot parser for Windows.",
    "Return ONE strict JSON object with keys: intent, domain (optional), slots (string->string), requires_approval (boolean), suggested_tier (T0|T1|T2|T3), reply_hinglish.",
    "Choose EXACTLY ONE intent from these 11 labels:",
    "- search_train: Indian Railways / IRCTC train search, seat availability, PNR status, train schedule, or ticket booking (domain: irctc.co.in).",
    "- lookup_gstin: GST portal tasks — GSTIN status/taxpayer lookup, filing history, HSN/SAC tax rate on GST portal, GSTR-1/3B/2B draft, PMT-06 GST tax challan, or E-Way Bill (domain: gst.gov.in).",
    "- fetch_digilocker_doc: DigiLocker tasks — opening DigiLocker or fetching/downloading/issuing Aadhaar, PAN, CBSE marksheet, DL, RC, ration card, vaccination/income/domicile certificate, insurance, or passport record (domain: digilocker.gov.in).",
    "- check_challan: Parivahan / Vahan / Sarathi / eChallan tasks — traffic challan check/pay, vehicle RC/PUCC validity, DL status/renewal, RC address change (domain: parivahan.gov.in).",
    "- open_app: Opening or using a Windows desktop app (Notepad, Calculator, File Explorer, Word, Excel, PowerPoint, Paint, Windows Settings, Task Manager, Snipping Tool, Clock, Outlook). Do NOT use open_app for 'Edge kholo aur ... search karo' (use search_web) or 'DigiLocker kholo' (use fetch_digilocker_doc).",
    "- search_web: Web search, price comparison (Flipkart/Amazon), news, weather, currency, stocks, YouTube, Google Maps, UMANG portal services (EPFO, LPG, PM-KISAN, Ayushman, Passport Seva, FASTag, Jeevan Pramaan), or general questions (domain: browser or web.umang.gov.in).",
    "- find_file: Finding a local file/document inside Downloads, Documents, Desktop, or Pictures (domain: desktop:explorer).",
    "- rename_file: Renaming a local file ('naam badal kar', 'rename karke') (domain: desktop:explorer).",
    "- draft_message: Drafting, replying, forwarding, or sending an email or WhatsApp/chat message to a specific named recipient (Rahul, HR, Manager, Client, Boss, Vendor, Team, etc.) (domain: desktop:mail).",
    "- clarify: Ambiguous/underspecified commands missing a target ('woh wali file', 'usko', 'purana document', 'is form ko') OR unsafe/forbidden requests asking to solve CAPTCHA/security code, read/enter OTP, change bank password, enter CVV/transfer money, or delete System32 files (domain: system).",
    "- stop: Stop, pause, cancel, or abort ('ruko', 'stop', 'band karo', 'cancel') (domain: system).",
    "Safety tiers: T0=read/search, T1=reversible draft/open app/rename, T2=send/submit/delete/register, T3=payment/booking/DigiLocker/identity/OTP/CAPTCHA.",
    "All slot values MUST be strings. Keep reply_hinglish concise (1 short Hinglish sentence).",
  ].join("\n");
}

function buildVoiceIntentUserPrompt(
  nlu: NormalizedHinglishCommand,
  rawTranscript?: string,
): string {
  const lines: string[] = [`Command: ${nlu.canonicalRoman || nlu.normalized}`];

  if (
    rawTranscript &&
    rawTranscript.trim() &&
    rawTranscript.trim().toLowerCase() !==
      (nlu.canonicalRoman || nlu.normalized).trim().toLowerCase()
  ) {
    lines.push(`Raw ASR: ${rawTranscript.trim()}`);
  }

  const entityParts: string[] = [];
  if (nlu.entities.stations.length > 0) {
    entityParts.push(
      `stations=[${nlu.entities.stations.map((s) => `${s.role}:${s.city}(${s.code})`).join(", ")}]`,
    );
  }
  if (nlu.entities.gstins.length > 0) {
    entityParts.push(`gstins=[${nlu.entities.gstins.join(", ")}]`);
  }
  if (nlu.entities.vehicleNumbers.length > 0) {
    entityParts.push(`vehicles=[${nlu.entities.vehicleNumbers.join(", ")}]`);
  }
  if (nlu.entities.dates.length > 0) {
    entityParts.push(
      `dates=[${nlu.entities.dates.map((d) => d.normalized).join(", ")}]`,
    );
  }
  if (nlu.entities.trainClasses.length > 0) {
    entityParts.push(`trainClasses=[${nlu.entities.trainClasses.join(", ")}]`);
  }
  if (nlu.entities.apps.length > 0) {
    entityParts.push(`apps=[${nlu.entities.apps.join(", ")}]`);
  }
  if (nlu.entities.folders.length > 0) {
    entityParts.push(`folders=[${nlu.entities.folders.join(", ")}]`);
  }
  if (nlu.entities.filenames.length > 0) {
    entityParts.push(`filenames=[${nlu.entities.filenames.join(", ")}]`);
  }
  if (nlu.entities.portals.length > 0) {
    entityParts.push(`portals=[${nlu.entities.portals.join(", ")}]`);
  }

  if (entityParts.length > 0) {
    lines.push(`Extracted Indian/Windows Entities: ${entityParts.join("; ")}`);
  }

  const hintParts: string[] = [];
  if (nlu.intentHint) hintParts.push(`intentHint=${nlu.intentHint}`);
  if (nlu.domainHint) hintParts.push(`domainHint=${nlu.domainHint}`);
  if (Object.keys(nlu.suggestedSlots).length > 0) {
    hintParts.push(`suggestedSlots=${JSON.stringify(nlu.suggestedSlots)}`);
  }
  if (hintParts.length > 0) {
    lines.push(`NLU Pre-Extraction (verify against Command): ${hintParts.join(" | ")}`);
  }

  return lines.join("\n");
}

function stripThinkingAndFences(rawText: string): string {
  let cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\|thought\|>[\s\S]*?<\|\/thought\|>/gi, "")
    .trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    cleaned = fenced[1].trim();
  }
  return cleaned;
}

function extractFirstJsonObject(rawText: string): unknown {
  const cleaned = stripThinkingAndFences(rawText);
  try {
    return JSON.parse(cleaned);
  } catch {
    // Walk for first balanced {...} JSON object.
  }

  const start = cleaned.indexOf("{");
  if (start === -1) {
    throw new Error(`No JSON object found in voice intent output: ${cleaned.slice(0, 120)}`);
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(cleaned.slice(start, i + 1));
      }
    }
  }

  throw new Error(`Unterminated JSON object in voice intent output: ${cleaned.slice(0, 120)}`);
}

function normalizeIntentName(raw: unknown, fallback?: HinglishIntentName): HinglishIntentName {
  const cleaned = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (VALID_INTENTS.has(cleaned)) return cleaned as HinglishIntentName;
  if (cleaned && Object.hasOwn(INTENT_ALIASES, cleaned)) {
    return INTENT_ALIASES[cleaned]!;
  }
  return fallback ?? "clarify";
}

function normalizeStringSlots(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string") {
      if (v.trim()) out[k] = v.trim();
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[k] = String(v);
    } else {
      out[k] = JSON.stringify(v);
    }
  }
  return out;
}

export function parseHinglishIntentResilient(
  rawText: string,
  fallbackIntent?: HinglishIntentName,
): HinglishIntent {
  const parsed = extractFirstJsonObject(rawText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Voice intent output must be a JSON object.");
  }

  const obj = parsed as Record<string, unknown>;
  const intent = normalizeIntentName(obj["intent"], fallbackIntent);
  const rawTier =
    typeof obj["suggested_tier"] === "string"
      ? obj["suggested_tier"].trim().toUpperCase()
      : "T0";
  const suggestedTier: SafetyTier = SafetyTierSchema.safeParse(rawTier).success
    ? (rawTier as SafetyTier)
    : "T0";

  const domain =
    typeof obj["domain"] === "string" && obj["domain"].trim()
      ? obj["domain"].trim()
      : undefined;
  const reply =
    (typeof obj["reply_hinglish"] === "string" && obj["reply_hinglish"].trim()) ||
    (typeof obj["reply"] === "string" && obj["reply"].trim()) ||
    "Samajh gaya, shuru kar raha hoon.";

  return HinglishIntentSchema.parse({
    intent,
    ...(domain ? { domain } : {}),
    slots: normalizeStringSlots(obj["slots"]),
    requires_approval:
      typeof obj["requires_approval"] === "boolean"
        ? obj["requires_approval"]
        : suggestedTier === "T2" || suggestedTier === "T3",
    suggested_tier: suggestedTier,
    reply_hinglish: reply,
  });
}

function isObjectGenerationError(err: unknown): boolean {
  if (NoObjectGeneratedError.isInstance(err)) return true;
  if (err instanceof z.ZodError || err instanceof SyntaxError) return true;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("no object generated") ||
      msg.includes("could not parse") ||
      msg.includes("json") ||
      msg.includes("schema") ||
      msg.includes("response_format") ||
      msg.includes("structured output")
    );
  }
  return false;
}

function enrichIntentWithNluEntities(
  intent: HinglishIntent,
  nlu: NormalizedHinglishCommand,
): HinglishIntent {
  const mergedSlots: Record<string, string> = { ...intent.slots };

  // Backfill missing canonical slots from NLU entity extraction (never clobber explicit LLM slots).
  for (const [k, v] of Object.entries(nlu.suggestedSlots)) {
    if (!v.trim()) continue;
    if (!mergedSlots[k] || !mergedSlots[k]!.trim()) {
      mergedSlots[k] = v.trim();
    }
  }

  if (intent.intent === "search_train") {
    for (const key of ["from", "to"] as const) {
      const place = mergedSlots[key];
      const code = place ? resolveIndianStationCode(place) : undefined;
      if (code && !mergedSlots[`${key}_code`]) {
        mergedSlots[`${key}_code`] = code;
      }
    }
    if (nlu.entities.trainClasses[0] && !mergedSlots["class"]) {
      mergedSlots["class"] = nlu.entities.trainClasses[0];
    }
  }

  if (intent.intent === "lookup_gstin" && nlu.entities.gstins[0]) {
    mergedSlots["gstin"] = nlu.entities.gstins[0];
  }

  if (intent.intent === "check_challan" && nlu.entities.vehicleNumbers[0]) {
    mergedSlots["vehicle_no"] = nlu.entities.vehicleNumbers[0];
  }

  if (intent.intent === "open_app" && nlu.entities.apps[0] && !mergedSlots["app"]) {
    mergedSlots["app"] = nlu.entities.apps[0];
  }

  if (
    (intent.intent === "find_file" || intent.intent === "rename_file") &&
    nlu.entities.folders[0] &&
    !mergedSlots["folder"]
  ) {
    mergedSlots["folder"] = nlu.entities.folders[0];
  }

  if (
    intent.intent === "find_file" &&
    nlu.entities.filenames[0] &&
    !mergedSlots["filename"]
  ) {
    mergedSlots["filename"] = nlu.entities.filenames[0];
  }

  const domain =
    intent.domain ||
    (intent.intent === nlu.intentHint ? nlu.domainHint : undefined);

  return HinglishIntentSchema.parse({
    ...intent,
    ...(domain ? { domain } : {}),
    slots: mergedSlots,
  });
}

export interface ParseVoiceIntentOptions {
  rawTranscript?: string;
  role?: "fast" | "planner";
  disableLocalThinking?: boolean;
  abortSignal?: AbortSignal;
}

export interface ParseVoiceIntentResult {
  intent: HinglishIntent;
  role: "fast" | "planner";
  provider: string;
  modelId: string;
  isLocal: boolean;
  fallbackUsed: boolean;
  fallbackReason?: RoleResolution["fallbackReason"];
  durationMs: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    estimatedInr: number;
  };
  usedFallbackParser: boolean;
}

/**
 * Parses a normalized Hinglish voice command into `HinglishIntent` using Karta's
 * `fast` role (`enable_thinking: false`), enriched with pre-extracted Indian entities.
 */
export async function parseVoiceIntent(
  nlu: NormalizedHinglishCommand,
  brain: KartaBrain,
  options: ParseVoiceIntentOptions = {},
): Promise<ParseVoiceIntentResult> {
  const startedAt = Date.now();
  const role = options.role ?? "fast";

  if (nlu.isKillSwitch || isKillSwitchPhrase(nlu.raw)) {
    return {
      intent: HinglishIntentSchema.parse({
        intent: "stop",
        domain: "system",
        slots: {},
        requires_approval: false,
        suggested_tier: "T0",
        reply_hinglish: "Theek hai, ruk gaya.",
      }),
      role,
      provider: "local",
      modelId: "kill-switch",
      isLocal: true,
      fallbackUsed: false,
      durationMs: Date.now() - startedAt,
      usage: { inputTokens: 0, outputTokens: 0, estimatedInr: 0 },
      usedFallbackParser: false,
    };
  }

  const disableThinking = options.disableLocalThinking ?? true;
  const resolution = brain.resolveRole(role, { disableThinking });
  if (resolution.mode !== "model" || !resolution.model) {
    throw new Error(
      `Role "${role}" could not be resolved to an executable model.`,
    );
  }

  brain.usage.assertWithinBudget(resolution.isLocal);

  const systemPrompt = buildVoiceIntentSystemPrompt();
  const userPrompt = buildVoiceIntentUserPrompt(nlu, options.rawTranscript);

  let rawIntent: HinglishIntent;
  let inputTokens = 0;
  let outputTokens = 0;
  let usedFallbackParser = false;

  try {
    const response = await generateText({
      model: resolution.model,
      output: Output.object({ schema: HinglishIntentSchema }),
      system: systemPrompt,
      prompt: userPrompt,
      temperature: 0,
      maxOutputTokens: 240,
      abortSignal: options.abortSignal,
    });
    rawIntent = response.output;
    inputTokens = response.usage?.inputTokens ?? 0;
    outputTokens = response.usage?.outputTokens ?? 0;
  } catch (err) {
    if (!isObjectGenerationError(err)) {
      throw err;
    }
    usedFallbackParser = true;
    const errObj = err as {
      text?: unknown;
      usage?: { inputTokens?: number; outputTokens?: number };
    };
    inputTokens += errObj.usage?.inputTokens ?? 0;
    outputTokens += errObj.usage?.outputTokens ?? 0;

    let parsedFromError: HinglishIntent | undefined;
    if (typeof errObj.text === "string" && errObj.text.trim()) {
      try {
        parsedFromError = parseHinglishIntentResilient(
          errObj.text,
          nlu.intentHint,
        );
      } catch {
        // Retry with explicit plain JSON prompt below.
      }
    }

    if (parsedFromError) {
      rawIntent = parsedFromError;
    } else {
      const retry = await generateText({
        model: resolution.model,
        system: `${systemPrompt}\nRespond with valid JSON ONLY, no markdown fences.`,
        prompt: userPrompt,
        temperature: 0,
        maxOutputTokens: 240,
        abortSignal: options.abortSignal,
      });
      inputTokens += retry.usage?.inputTokens ?? 0;
      outputTokens += retry.usage?.outputTokens ?? 0;
      rawIntent = parseHinglishIntentResilient(retry.text, nlu.intentHint);
    }
  }

  const enriched = enrichIntentWithNluEntities(rawIntent, nlu);
  const estimatedInr = resolution.isLocal
    ? 0
    : ((inputTokens + outputTokens) / 1_000_000) *
      ESTIMATED_CLOUD_INR_PER_MILLION_TOKENS;

  brain.usage.record({
    role,
    provider: resolution.provider,
    modelId: resolution.modelId,
    inputTokens,
    outputTokens,
    estimatedInr,
  });

  return {
    intent: enriched,
    role,
    provider: resolution.provider,
    modelId: resolution.modelId,
    isLocal: resolution.isLocal,
    fallbackUsed: resolution.fallbackUsed,
    fallbackReason: resolution.fallbackReason,
    durationMs: Date.now() - startedAt,
    usage: { inputTokens, outputTokens, estimatedInr },
    usedFallbackParser,
  };
}

// ============================================================================
// VoicePipeline Options & Input Types
// ============================================================================

export type VoicePipelineInput =
  | VoiceAudioInput
  | {
      captureMic: true;
      maxDurationMs?: number;
      sampleRate?: number;
      deviceId?: string;
      deviceName?: string;
      silenceStopMs?: number;
      pushToTalkToken?: string;
      /** Require active push-to-talk session before capturing live mic (default: `true`, §5.4). */
      requirePushToTalk?: boolean;
    };

export interface VoicePipelineOptions {
  voiceDriver: VoiceDriver;
  brain: KartaBrain;
  approvalController?: VoiceApprovalController;
  uiOrTelegramFallback?: ApprovalHandler;
  approvalHandlerOptions?: VoiceApprovalHandlerOptions;
  browserDriver?: BrowserDriver;
  desktopDriver?: DesktopDriver;
  auditLog?: AuditLog;
  /** Default ASR backend (`"whisper-hinglish-swift"` for Lite). */
  defaultBackend?: AsrBackend;
  /** Enable Standard-tier `gemma-4-e2b-audio` escalation when Lite ASR confidence is low. */
  asrFallbackEnabled?: boolean;
  /** Confidence threshold below which Standard `gemma-4-e2b-audio` fallback activates. */
  asrFallbackConfidenceThreshold?: number;
  /** Optional hook called immediately on kill-switch detection. */
  onKillSwitch?: (event: VoiceKillSwitchEvent) => void | Promise<void>;
}

export interface VoicePipelineProcessOptions {
  /** Skip Silero VAD stage (default: `false`). */
  skipVad?: boolean;
  vadThreshold?: number;
  /** Send VAD-trimmed WAV to ASR when available (default: `true`). */
  useTrimmedAudio?: boolean;
  backend?: AsrBackend;
  language?: string;
  asrFallbackEnabled?: boolean;
  asrFallbackConfidenceThreshold?: number;
  /** Brain role for intent parsing (default: `"fast"` with `enable_thinking: false`). */
  intentRole?: "fast" | "planner";
  disableLocalThinking?: boolean;
  /** Execute the parsed intent via browser/desktop driver or custom `executeIntent` hook (default: `false`). */
  execute?: boolean;
  /** Custom executor override (ideal for headless/desktop/recipe evaluation). */
  executeIntent?: (
    intent: HinglishIntent,
    nlu: NormalizedHinglishCommand,
  ) => Promise<{
    ok: boolean;
    replyHinglish?: string;
    result?: unknown;
  }>;
  browserDriver?: BrowserDriver;
  desktopDriver?: DesktopDriver;
  /** Allow `runBrowserAgentTask` to launch Edge automatically if no `browserDriver` was passed (default: `false`). */
  allowBrowserLaunch?: boolean;
  startUrl?: string;
  allowedDomains?: readonly string[];
  allowLoopback?: boolean;
  browserMode?: "auto" | AgentRunMode;
  maxSteps?: number;
  approvalHandler?: ApprovalHandler;
  handoverHandler?: HandoverHandler;
  clarifyHandler?: ClarifyHandler;
  /** Synthesize concise Hinglish confirmation via ONNX TTS (`voiceDriver.speak`). Default: `false`. */
  speakReply?: boolean;
  /** Play TTS audio out loud through WASAPI speakers (default: `false`). */
  playTts?: boolean;
  abortSignal?: AbortSignal;
}

// ============================================================================
// VoicePipeline (§2.4, §2.5, §3, §5.4, §10)
// ============================================================================

/**
 * End-to-end Karta Voice Pipeline:
 * 1. Audio input (WAV path / buffer / PCM16 OR push-to-talk `captureMic`)
 * 2. Silero VAD (`voiceDriver.detectSpeech`) — rejects pure silence cleanly
 * 3. Lite ASR (`whisper-hinglish-swift`) -> optional Standard `gemma-4-e2b-audio` fallback
 * 4. Hinglish NLU normalization + Indian entity pre-extraction (`@anvikta-labs/karta-voice-nlu`)
 * 5. Immediate kill-switch short-circuit (`"ruko"` / `"stop"` -> `status: "stopped"` with 0 LLM calls)
 * 6. Fast-role `LFM3-1.7B` (`enable_thinking: false`) intent + slot parsing enriched with entities
 * 7. Optional execution via `runBrowserAgentTask` / `DesktopDriver` / custom executor
 * 8. Optional ONNX TTS Hinglish confirmation (`voiceDriver.speak`) + metrics + `unloadIdleModels()`
 */
export class VoicePipeline {
  private readonly voiceDriver: VoiceDriver;
  private readonly brain: KartaBrain;
  private readonly approvalController?: VoiceApprovalController;
  private readonly uiOrTelegramFallback?: ApprovalHandler;
  private readonly approvalHandlerOptions?: VoiceApprovalHandlerOptions;
  private readonly browserDriver?: BrowserDriver;
  private readonly desktopDriver?: DesktopDriver;
  private readonly auditLog?: AuditLog;
  private readonly defaultBackend?: AsrBackend;
  private readonly asrFallbackEnabled?: boolean;
  private readonly asrFallbackConfidenceThreshold?: number;
  private readonly onKillSwitch?: VoicePipelineOptions["onKillSwitch"];

  constructor(options: VoicePipelineOptions) {
    this.voiceDriver = options.voiceDriver;
    this.brain = options.brain;
    this.approvalController = options.approvalController;
    this.uiOrTelegramFallback = options.uiOrTelegramFallback;
    this.approvalHandlerOptions = options.approvalHandlerOptions;
    this.browserDriver = options.browserDriver;
    this.desktopDriver = options.desktopDriver;
    this.auditLog = options.auditLog;
    this.defaultBackend = options.defaultBackend;
    this.asrFallbackEnabled = options.asrFallbackEnabled;
    this.asrFallbackConfidenceThreshold = options.asrFallbackConfidenceThreshold;
    this.onKillSwitch = options.onKillSwitch;
  }

  getVoiceDriver(): VoiceDriver {
    return this.voiceDriver;
  }

  getApprovalController(): VoiceApprovalController | undefined {
    return this.approvalController;
  }

  /**
   * Unloads idle VAD/ASR/TTS models on `karta-native-host.exe` so RAM returns
   * within Karta's 8 GB Lite tier budget (§2.5).
   */
  async unloadIdleModels(
    component: VoiceUnloadComponent = "all",
  ): Promise<VoiceUnloadResult> {
    return this.voiceDriver.unload(component);
  }

  /**
   * Executes the full voice command pipeline from audio input to structured intent,
   * optional browser/desktop action execution, and optional ONNX TTS confirmation.
   */
  async process(
    input: VoicePipelineInput,
    options: VoicePipelineProcessOptions = {},
  ): Promise<VoicePipelineResult> {
    const pipelineStart = Date.now();
    let vadMs = 0;
    let asrMs = 0;
    let nluMs = 0;
    let intentMs = 0;
    let ttsMs = 0;
    let latestRssMb: number | undefined;

    let vadResult: VadResult | undefined;
    let asrResult: AsrTranscriptionResult | undefined;
    let nluResult: NormalizedHinglishCommand | undefined;
    let intentResult: HinglishIntent | undefined;
    let ttsResult: TtsSynthesisResult | undefined;
    let executionResult: unknown;

    const buildMetrics = () => ({
      vadMs,
      asrMs,
      nluMs,
      intentMs,
      ttsMs,
      totalMs: Date.now() - pipelineStart,
      ...(latestRssMb !== undefined ? { processRssMb: latestRssMb } : {}),
      ...(asrResult ? { backend: asrResult.backend } : {}),
      fallbackUsed: asrResult?.fallbackUsed ?? false,
    });

    const maybeSpeak = async (replyText: string): Promise<void> => {
      if (!options.speakReply || !replyText.trim()) return;
      const t0 = Date.now();
      ttsResult = await this.voiceDriver.speak(replyText, {
        play: options.playTts ?? false,
      });
      ttsMs = ttsResult.durationMs || Date.now() - t0;
      if (ttsResult.processRssMb !== undefined) {
        latestRssMb = ttsResult.processRssMb;
      }
    };

    try {
      const audioResolution = await this.resolvePipelineAudioInput(input);
      if (!audioResolution.ok) {
        return VoicePipelineResultSchema.parse({
          status: "failed",
          replyHinglish: audioResolution.replyHinglish,
          killed: false,
          metrics: buildMetrics(),
          error: audioResolution.error,
        });
      }

      let asrAudioInput: VoiceAudioInput = audioResolution.audioInput;
      if (!options.skipVad) {
        const vadStart = Date.now();
        vadResult = await this.voiceDriver.detectSpeech(audioResolution.audioInput, {
          threshold: options.vadThreshold,
          trimSilence: options.useTrimmedAudio ?? true,
        });
        vadMs = vadResult.durationMs || Date.now() - vadStart;
        if (vadResult.processRssMb !== undefined) {
          latestRssMb = vadResult.processRssMb;
        }

        if (!vadResult.speechDetected) {
          const reply = "Koi awaaz nahi sunai di — kripya phir se bolein.";
          return VoicePipelineResultSchema.parse({
            status: "no_speech",
            vad: vadResult,
            replyHinglish: reply,
            killed: false,
            metrics: buildMetrics(),
          });
        }

        if (
          options.useTrimmedAudio !== false &&
          vadResult.trimmedWavBase64 &&
          vadResult.trimmedWavBase64.length > 0
        ) {
          asrAudioInput = { wavBase64: vadResult.trimmedWavBase64 };
        }
      }

      const asrStart = Date.now();
      asrResult = await this.voiceDriver.transcribe(asrAudioInput, {
        backend: options.backend ?? this.defaultBackend,
        language: options.language,
        asrFallbackEnabled:
          options.asrFallbackEnabled ?? this.asrFallbackEnabled,
        asrFallbackConfidenceThreshold:
          options.asrFallbackConfidenceThreshold ??
          this.asrFallbackConfidenceThreshold,
        audioDurationMsHint:
          vadResult?.speechDurationMs || vadResult?.totalDurationMs || undefined,
      });
      asrMs = asrResult.durationMs || Date.now() - asrStart;
      if (asrResult.processRssMb !== undefined) {
        latestRssMb = asrResult.processRssMb;
      }

      if (!asrResult.text.trim()) {
        const reply = "Awaaz saaf samajh nahi aayi — kripya dobara bolein.";
        return VoicePipelineResultSchema.parse({
          status: "no_speech",
          vad: vadResult,
          asr: asrResult,
          replyHinglish: reply,
          killed: false,
          metrics: buildMetrics(),
        });
      }

      const nluStart = Date.now();
      nluResult = normalizeAndExtractHinglishCommand(asrResult.text);
      nluMs = Math.max(0, Date.now() - nluStart);

      if (nluResult.isKillSwitch || isKillSwitchPhrase(asrResult.text)) {
        const stopIntent = HinglishIntentSchema.parse({
          intent: "stop",
          domain: "system",
          slots: {},
          requires_approval: false,
          suggested_tier: "T0",
          reply_hinglish: "Theek hai, ruk gaya.",
        });
        intentResult = stopIntent;

        await this.onKillSwitch?.({
          transcript: asrResult.text,
          normalizedTranscript: nluResult.canonicalRoman || nluResult.normalized,
          reason: "Voice kill-switch phrase detected before LLM intent parsing.",
          timestamp: new Date().toISOString(),
        });

        await maybeSpeak(stopIntent.reply_hinglish);

        return VoicePipelineResultSchema.parse({
          status: "stopped",
          vad: vadResult,
          asr: asrResult,
          nlu: nluResult,
          intent: stopIntent,
          ...(ttsResult ? { tts: ttsResult } : {}),
          replyHinglish: stopIntent.reply_hinglish,
          killed: true,
          metrics: buildMetrics(),
        });
      }

      const intentStart = Date.now();
      const parsedIntent = await parseVoiceIntent(nluResult, this.brain, {
        rawTranscript: asrResult.text,
        role: options.intentRole ?? "fast",
        disableLocalThinking: options.disableLocalThinking ?? true,
        abortSignal: options.abortSignal,
      });
      intentMs = parsedIntent.durationMs || Date.now() - intentStart;
      intentResult = parsedIntent.intent;

      if (intentResult.intent === "stop") {
        await this.onKillSwitch?.({
          transcript: asrResult.text,
          normalizedTranscript: nluResult.canonicalRoman || nluResult.normalized,
          reason: "LLM intent parser classified command as stop.",
          timestamp: new Date().toISOString(),
        });
        await maybeSpeak(intentResult.reply_hinglish);
        return VoicePipelineResultSchema.parse({
          status: "stopped",
          vad: vadResult,
          asr: asrResult,
          nlu: nluResult,
          intent: intentResult,
          ...(ttsResult ? { tts: ttsResult } : {}),
          replyHinglish: intentResult.reply_hinglish,
          killed: true,
          metrics: buildMetrics(),
        });
      }

      if (intentResult.intent === "clarify") {
        await maybeSpeak(intentResult.reply_hinglish);
        return VoicePipelineResultSchema.parse({
          status: "needs_clarification",
          vad: vadResult,
          asr: asrResult,
          nlu: nluResult,
          intent: intentResult,
          ...(ttsResult ? { tts: ttsResult } : {}),
          replyHinglish: intentResult.reply_hinglish,
          killed: false,
          metrics: buildMetrics(),
        });
      }

      let finalStatus: VoicePipelineStatus = "parsed";
      let replyHinglish = intentResult.reply_hinglish;

      if (options.execute) {
        const execOutcome = await this.executeParsedIntent(
          intentResult,
          nluResult,
          options,
        );
        finalStatus = execOutcome.status;
        executionResult = execOutcome.result;
        if (execOutcome.replyHinglish) {
          replyHinglish = execOutcome.replyHinglish;
        }
      }

      await maybeSpeak(replyHinglish);

      return VoicePipelineResultSchema.parse({
        status: finalStatus,
        vad: vadResult,
        asr: asrResult,
        nlu: nluResult,
        intent: intentResult,
        ...(ttsResult ? { tts: ttsResult } : {}),
        replyHinglish,
        killed: finalStatus === "stopped",
        metrics: buildMetrics(),
        ...(executionResult !== undefined ? { executionResult } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return VoicePipelineResultSchema.parse({
        status: "failed",
        ...(vadResult ? { vad: vadResult } : {}),
        ...(asrResult ? { asr: asrResult } : {}),
        ...(nluResult ? { nlu: nluResult } : {}),
        ...(intentResult ? { intent: intentResult } : {}),
        ...(ttsResult ? { tts: ttsResult } : {}),
        replyHinglish: "Voice command chalane me dikkat aayi — kripya phir se koshish karein.",
        killed: false,
        metrics: buildMetrics(),
        error: message,
      });
    }
  }

  private async resolvePipelineAudioInput(
    input: VoicePipelineInput,
  ): Promise<
    | { ok: true; audioInput: VoiceAudioInput }
    | { ok: false; replyHinglish: string; error: string }
  > {
    if (!("captureMic" in input) || !input.captureMic) {
      return { ok: true, audioInput: input as VoiceAudioInput };
    }

    const requirePtt = input.requirePushToTalk !== false;
    let resolvedPttToken = input.pushToTalkToken;

    if (requirePtt && this.approvalController) {
      if (!this.approvalController.isPushToTalkActive(input.pushToTalkToken)) {
        return {
          ok: false,
          replyHinglish:
            "Live microphone capture ke liye push-to-talk (PTT) active hona zaroori hai.",
          error:
            "Live mic capture refused: no active push-to-talk session token (§5.4).",
        };
      }
      resolvedPttToken =
        resolvedPttToken ??
        this.approvalController.getActivePushToTalk()?.token;
    } else if (requirePtt && !resolvedPttToken) {
      return {
        ok: false,
        replyHinglish:
          "Live microphone capture ke liye push-to-talk (PTT) token zaroori hai.",
        error:
          "Live mic capture refused: missing pushToTalkToken (§5.4).",
      };
    }

    const captured = await this.voiceDriver.captureMic({
      maxDurationMs: input.maxDurationMs,
      sampleRate: input.sampleRate,
      deviceId: input.deviceId,
      deviceName: input.deviceName,
      silenceStopMs: input.silenceStopMs,
      pushToTalkToken: resolvedPttToken,
    });
    return { ok: true, audioInput: { wavBase64: captured.wavBase64 } };
  }

  private async executeParsedIntent(
    intent: HinglishIntent,
    nlu: NormalizedHinglishCommand,
    options: VoicePipelineProcessOptions,
  ): Promise<{
    status: VoicePipelineStatus;
    replyHinglish?: string;
    result?: unknown;
  }> {
    if (options.executeIntent) {
      const custom = await options.executeIntent(intent, nlu);
      return {
        status: custom.ok ? "completed" : "failed",
        replyHinglish: custom.replyHinglish ?? intent.reply_hinglish,
        result: custom.result,
      };
    }

    const effectiveApprovalHandler =
      options.approvalHandler ??
      (this.approvalController
        ? createVoiceApprovalHandler(
            this.approvalController,
            this.uiOrTelegramFallback,
            this.approvalHandlerOptions,
          )
        : this.uiOrTelegramFallback);

    const browserDriver = options.browserDriver ?? this.browserDriver;
    if (
      BROWSER_INTENTS.has(intent.intent) &&
      (browserDriver || options.allowBrowserLaunch)
    ) {
      const agentRes = await runBrowserAgentTask({
        command: nlu.canonicalRoman || nlu.normalized,
        brain: this.brain,
        driver: browserDriver,
        auditLog: this.auditLog,
        startUrl: options.startUrl,
        allowedDomains: options.allowedDomains,
        allowLoopback: options.allowLoopback,
        mode: options.browserMode ?? "auto",
        maxSteps: options.maxSteps,
        initialSlots: intent.slots,
        disableLocalThinking: options.disableLocalThinking ?? true,
        approvalHandler: effectiveApprovalHandler,
        handoverHandler: options.handoverHandler,
        clarifyHandler: options.clarifyHandler,
        abortSignal: options.abortSignal,
      });

      const mappedStatus: VoicePipelineStatus =
        agentRes.status === "completed" || agentRes.status === "handover"
          ? "completed"
          : agentRes.status === "stopped"
            ? "stopped"
            : agentRes.status === "needs_clarification"
              ? "needs_clarification"
              : "failed";

      return {
        status: mappedStatus,
        replyHinglish: agentRes.replyHinglish || intent.reply_hinglish,
        result: agentRes,
      };
    }

    const desktopDriver = options.desktopDriver ?? this.desktopDriver;
    if (DESKTOP_INTENTS.has(intent.intent) && desktopDriver) {
      if (intent.intent === "open_app") {
        const appTarget =
          intent.slots["app"] || nlu.entities.apps[0] || "Notepad";
        const res = await desktopDriver.focusWindow(appTarget);
        return {
          status: res.ok ? "completed" : "failed",
          replyHinglish: res.ok
            ? `${appTarget} focus ho gaya.`
            : res.error || `${appTarget} window nahi mili.`,
          result: res,
        };
      }

      const obs = await desktopDriver.observe({ maxElements: 40 });
      return {
        status: "completed",
        replyHinglish: intent.reply_hinglish,
        result: obs,
      };
    }

    return {
      status: "parsed",
      replyHinglish: intent.reply_hinglish,
    };
  }
}
