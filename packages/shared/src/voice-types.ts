import { z } from "zod";
import { HinglishIntentSchema, SafetyTierSchema } from "./actions.js";
import { BoundingBoxSchema } from "./browser-types.js";

// ============================================================================
// Constants (§2.5, §3, §5.4)
// ============================================================================

export const HINDI_OCR_REQUIRED_CAPABILITY = "Language.Basic~~~hi-IN" as const;

export const HINDI_OCR_INSTALL_COMMAND =
  "Add-WindowsCapability -Online -Name Language.Basic~~~hi-IN" as const;

export const DEFAULT_VOICE_IDLE_TIMEOUT_MS = 120_000 as const;

export const LITE_RAM_BUDGET_MB = 2_560 as const;

// ============================================================================
// Audio Device, Capture & VAD Schemas (§3)
// ============================================================================

export const VoiceDeviceDirectionSchema = z.enum(["input", "output"]);
export type VoiceDeviceDirection = z.infer<typeof VoiceDeviceDirectionSchema>;

export const VoiceDeviceInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  isDefault: z.boolean().default(false),
  channels: z.number().int().positive().default(1),
  sampleRate: z.number().int().positive().default(16_000),
  direction: VoiceDeviceDirectionSchema.default("input"),
});
export type VoiceDeviceInfo = z.infer<typeof VoiceDeviceInfoSchema>;

export const VoiceCaptureResultSchema = z.object({
  wavBase64: z.string().min(1),
  sampleRate: z.number().int().positive(),
  channels: z.number().int().positive().default(1),
  durationMs: z.number().nonnegative(),
  deviceName: z.string().optional(),
});
export type VoiceCaptureResult = z.infer<typeof VoiceCaptureResultSchema>;

export const VadSegmentSchema = z.object({
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  confidence: z.number().min(0).max(1),
});
export type VadSegment = z.infer<typeof VadSegmentSchema>;

export const VadResultSchema = z.object({
  speechDetected: z.boolean(),
  segments: z.array(VadSegmentSchema).default(() => []),
  totalDurationMs: z.number().nonnegative(),
  speechDurationMs: z.number().nonnegative(),
  trimmedWavBase64: z.string().optional(),
  durationMs: z.number().nonnegative(),
  modelLoaded: z.boolean().default(true),
  processRssMb: z.number().nonnegative().optional(),
});
export type VadResult = z.infer<typeof VadResultSchema>;

// ============================================================================
// ASR & TTS Schemas (§2.4, §2.5, §3)
// ============================================================================

export const AsrBackendSchema = z.enum([
  "whisper-hinglish-swift",
  "gemma-4-e2b-audio",
  "indicconformer-hi-onnx",
]);
export type AsrBackend = z.infer<typeof AsrBackendSchema>;

export const AsrSegmentSchema = z.object({
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string(),
  confidence: z.number().min(0).max(1).optional(),
});
export type AsrSegment = z.infer<typeof AsrSegmentSchema>;

export const AsrTranscriptionResultSchema = z.object({
  text: z.string(),
  backend: AsrBackendSchema,
  language: z.string().min(1).default("hi-Latn"),
  durationMs: z.number().nonnegative(),
  audioDurationMs: z.number().nonnegative(),
  rtf: z.number().nonnegative(),
  confidence: z.number().min(0).max(1),
  segments: z.array(AsrSegmentSchema).default(() => []),
  fallbackUsed: z.boolean().default(false),
  processRssMb: z.number().nonnegative().optional(),
});
export type AsrTranscriptionResult = z.infer<
  typeof AsrTranscriptionResultSchema
>;

export const TtsSynthesisResultSchema = z.object({
  wavBase64: z.string(),
  sampleRate: z.number().int().positive(),
  channels: z.number().int().positive().default(1),
  durationMs: z.number().nonnegative(),
  audioDurationMs: z.number().nonnegative().optional(),
  backend: z.string().min(1),
  modelLoaded: z.boolean(),
  played: z.boolean().default(false),
  processRssMb: z.number().nonnegative().optional(),
});
export type TtsSynthesisResult = z.infer<typeof TtsSynthesisResultSchema>;

// ============================================================================
// Audio Playback Interlock & On-Demand Lifecycle Schemas (§2.5, §5.4)
// ============================================================================

export const AudioSessionStateSchema = z.enum([
  "inactive",
  "active",
  "expired",
]);
export type AudioSessionState = z.infer<typeof AudioSessionStateSchema>;

export const ActiveAudioSessionSchema = z.object({
  pid: z.number().int().nonnegative(),
  processName: z.string(),
  state: AudioSessionStateSchema,
  peak: z.number().min(0).max(1),
});
export type ActiveAudioSession = z.infer<typeof ActiveAudioSessionSchema>;

export const AudioPlaybackStatusSchema = z.object({
  kartaAudioPlaying: z.boolean(),
  activeAudioSessions: z.array(ActiveAudioSessionSchema).default(() => []),
  checkedAt: z.string().min(1).optional(),
  monitoredPids: z.array(z.number().int().nonnegative()).optional(),
});
export type AudioPlaybackStatus = z.infer<typeof AudioPlaybackStatusSchema>;

export const VoiceUnloadComponentSchema = z.enum([
  "all",
  "vad",
  "asr",
  "tts",
]);
export type VoiceUnloadComponent = z.infer<typeof VoiceUnloadComponentSchema>;

export const VoiceUnloadResultSchema = z.object({
  beforeRssMb: z.number().nonnegative(),
  afterRssMb: z.number().nonnegative(),
  unloaded: z.array(z.string()).default(() => []),
  unloadCount: z.number().int().nonnegative().optional(),
});
export type VoiceUnloadResult = z.infer<typeof VoiceUnloadResultSchema>;

export const VoiceResourceStatusSchema = z.object({
  vadLoaded: z.boolean(),
  asrLoaded: z.boolean(),
  asrBackend: AsrBackendSchema.nullable(),
  ttsLoaded: z.boolean(),
  idleTimeoutMs: z.number().int().nonnegative(),
  processRssMb: z.number().nonnegative(),
  peakRssMb: z.number().nonnegative(),
  unloadCount: z.number().int().nonnegative(),
  kartaAudioPlaying: z.boolean(),
  activeAudioSessions: z.array(ActiveAudioSessionSchema).default(() => []),
});
export type VoiceResourceStatus = z.infer<typeof VoiceResourceStatusSchema>;

// ============================================================================
// Voice Approval Guards (§5.4)
// ============================================================================

export const VoiceApprovalPhraseClassSchema = z.enum([
  "approve",
  "deny",
  "kill_switch",
  "ambiguous",
]);
export type VoiceApprovalPhraseClass = z.infer<
  typeof VoiceApprovalPhraseClassSchema
>;

export const VoiceApprovalOutcomeSchema = z.enum([
  "approved",
  "denied",
  "kill_switch",
  "rejected_no_ptt",
  "rejected_audio_playing",
  "rejected_t3_requires_ui_or_telegram",
  "ambiguous",
]);
export type VoiceApprovalOutcome = z.infer<typeof VoiceApprovalOutcomeSchema>;

export const VoiceApprovalContextSchema = z.object({
  tier: SafetyTierSchema,
  pushToTalkActive: z.boolean(),
  pushToTalkToken: z.string().min(1).optional(),
  kartaAudioPlaying: z.boolean(),
  actionSummary: z.string().min(1),
});
export type VoiceApprovalContext = z.infer<typeof VoiceApprovalContextSchema>;

export const VoiceApprovalDecisionSchema = z.object({
  approved: z.boolean(),
  outcome: VoiceApprovalOutcomeSchema,
  reason: z.string().min(1),
  messageHinglish: z.string().min(1),
  phraseClass: VoiceApprovalPhraseClassSchema.optional(),
  normalizedTranscript: z.string().optional(),
});
export type VoiceApprovalDecision = z.infer<typeof VoiceApprovalDecisionSchema>;

// ============================================================================
// Windows.Media.Ocr & Hindi Language Pack Schemas (§3, §5.1, §5.2)
// ============================================================================

export const OcrLanguagePackStatusSchema = z.object({
  hindiInstalled: z.boolean(),
  installedLanguages: z.array(z.string()).default(() => []),
  activeLanguage: z.string().min(1),
  requiredCapability: z
    .literal(HINDI_OCR_REQUIRED_CAPABILITY)
    .default(HINDI_OCR_REQUIRED_CAPABILITY),
  installCommand: z.string().min(1),
  notice: z.string(),
});
export type OcrLanguagePackStatus = z.infer<typeof OcrLanguagePackStatusSchema>;

export const OcrWordSchema = z.object({
  text: z.string(),
  bounds: BoundingBoxSchema,
});
export type OcrWord = z.infer<typeof OcrWordSchema>;

export const OcrLineSchema = z.object({
  text: z.string(),
  bounds: BoundingBoxSchema.optional(),
  words: z.array(OcrWordSchema).default(() => []),
});
export type OcrLine = z.infer<typeof OcrLineSchema>;

export const OcrResultSchema = z.object({
  language: z.string().min(1),
  hindiUsed: z.boolean(),
  text: z.string(),
  lines: z.array(OcrLineSchema).default(() => []),
  redactedCount: z.number().int().nonnegative().default(0),
  captchaRefused: z.boolean().default(false),
  notice: z.string().optional(),
  durationMs: z.number().nonnegative(),
});
export type OcrResult = z.infer<typeof OcrResultSchema>;

// ============================================================================
// Hinglish Voice NLU Normalization & Entity Schemas (§7, §10)
// ============================================================================

export const DetectedScriptSchema = z.enum(["latin", "devanagari", "mixed"]);
export type DetectedScript = z.infer<typeof DetectedScriptSchema>;

export const ExtractedStationEntitySchema = z.object({
  raw: z.string().min(1),
  code: z.string().min(1),
  city: z.string().min(1),
  role: z.enum(["from", "to", "unspecified"]).default("unspecified"),
});
export type ExtractedStationEntity = z.infer<
  typeof ExtractedStationEntitySchema
>;

export const ExtractedDateEntitySchema = z.object({
  raw: z.string().min(1),
  normalized: z.string().min(1),
  dayOffset: z.number().int().optional(),
  timeOfDay: z.enum(["morning", "afternoon", "evening", "night"]).optional(),
});
export type ExtractedDateEntity = z.infer<typeof ExtractedDateEntitySchema>;

export const ExtractedHinglishEntitiesSchema = z.object({
  stations: z.array(ExtractedStationEntitySchema).default(() => []),
  gstins: z.array(z.string()).default(() => []),
  vehicleNumbers: z.array(z.string()).default(() => []),
  mobileNumbers: z.array(z.string()).default(() => []),
  pans: z.array(z.string()).default(() => []),
  dates: z.array(ExtractedDateEntitySchema).default(() => []),
  trainClasses: z.array(z.string()).default(() => []),
  apps: z.array(z.string()).default(() => []),
  folders: z.array(z.string()).default(() => []),
  filenames: z.array(z.string()).default(() => []),
  numbers: z.array(z.number()).default(() => []),
  portals: z.array(z.string()).default(() => []),
});
export type ExtractedHinglishEntities = z.infer<
  typeof ExtractedHinglishEntitiesSchema
>;

export const HinglishIntentNameSchema = HinglishIntentSchema.shape.intent;
export type HinglishIntentName = z.infer<typeof HinglishIntentNameSchema>;

export const NormalizedHinglishCommandSchema = z.object({
  raw: z.string(),
  normalized: z.string(),
  canonicalRoman: z.string(),
  detectedScript: DetectedScriptSchema,
  asrCorrectionsApplied: z.array(z.string()).default(() => []),
  isKillSwitch: z.boolean(),
  entities: ExtractedHinglishEntitiesSchema,
  intentHint: HinglishIntentNameSchema.optional(),
  domainHint: z.string().optional(),
  suggestedSlots: z.record(z.string(), z.string()).default(() => ({})),
});
export type NormalizedHinglishCommand = z.infer<
  typeof NormalizedHinglishCommandSchema
>;

// ============================================================================
// End-to-End Voice Pipeline Result Schema (§2.5, §3, §10)
// ============================================================================

export const VoicePipelineStatusSchema = z.enum([
  "parsed",
  "completed",
  "stopped",
  "no_speech",
  "needs_clarification",
  "failed",
]);
export type VoicePipelineStatus = z.infer<typeof VoicePipelineStatusSchema>;

export const VoicePipelineMetricsSchema = z.object({
  vadMs: z.number().nonnegative().default(0),
  asrMs: z.number().nonnegative().default(0),
  nluMs: z.number().nonnegative().default(0),
  intentMs: z.number().nonnegative().default(0),
  ttsMs: z.number().nonnegative().default(0),
  totalMs: z.number().nonnegative().default(0),
  processRssMb: z.number().nonnegative().optional(),
  backend: AsrBackendSchema.optional(),
  fallbackUsed: z.boolean().default(false),
});
export type VoicePipelineMetrics = z.infer<typeof VoicePipelineMetricsSchema>;

export const VoicePipelineResultSchema = z.object({
  status: VoicePipelineStatusSchema,
  vad: VadResultSchema.optional(),
  asr: AsrTranscriptionResultSchema.optional(),
  nlu: NormalizedHinglishCommandSchema.optional(),
  intent: HinglishIntentSchema.optional(),
  tts: TtsSynthesisResultSchema.optional(),
  replyHinglish: z.string().optional(),
  killed: z.boolean().default(false),
  metrics: VoicePipelineMetricsSchema.default(() => ({
    vadMs: 0,
    asrMs: 0,
    nluMs: 0,
    intentMs: 0,
    ttsMs: 0,
    totalMs: 0,
    fallbackUsed: false,
  })),
  executionResult: z.unknown().optional(),
  error: z.string().optional(),
});
export type VoicePipelineResult = z.infer<typeof VoicePipelineResultSchema>;
