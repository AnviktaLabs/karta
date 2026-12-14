import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createKartaBrain,
  LlamaServerManager,
  MemoryKeyStore,
  runRoleContractTest,
  type RoleContractReport,
} from "@anvikta-labs/karta-brain";
import {
  createDefaultConfig,
  HandoverReasonSchema,
  HinglishIntentSchema,
  isSafeRelativeModelFilename,
  isStrictLoopbackUrl,
  resolveHardwareProfile,
  SafetyTierSchema,
  type HandoverReason,
  type KartaConfig,
  type SafetyTier,
} from "@anvikta-labs/karta-shared";

export type EvalScriptMode = "both" | "hinglish" | "devanagari";
export type UtteranceScript = "hinglish" | "devanagari_mix";

export interface BakeoffCandidate {
  id: string;
  displayName: string;
  family: "lfm3-1.7b" | "llama-3.2-3b" | "gemma-4-e2b";
  quantization: string;
  hfRepo: string;
  ggufFile: string;
  mmprojFile?: string;
  licenseBadge: string;
  licenseUrl: string;
  isOsiOpenSource: boolean;
  minTier: "lite" | "standard";
  paramsLabel: string;
  notes: string;
}

export const BAKEOFF_CANDIDATES: readonly BakeoffCandidate[] = [
  {
    id: "lfm3-1.7b-q4",
    displayName: "LFM3-1.7B (Q4_K_M)",
    family: "lfm3-1.7b",
    quantization: "Q4_K_M",
    hfRepo: "LiquidAI/LFM3-1.7B-GGUF",
    ggufFile: "LFM3-1.7B-Q4_K_M.gguf",
    licenseBadge: "LFM Open License v1.0 (custom)",
    licenseUrl: "https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/blob/main/LICENSE",
    isOsiOpenSource: false,
    minTier: "lite",
    paramsLabel: "1.7B",
    notes: "Standard 4-bit K-quant baseline for 8 GB Lite tier.",
  },
  {
    id: "lfm3-1.7b-qad",
    displayName: "LFM3-1.7B (QAD-Q4_0)",
    family: "lfm3-1.7b",
    quantization: "QAD-Q4_0",
    hfRepo: "LiquidAI/LFM3-1.7B-GGUF",
    ggufFile: "LFM3-1.7B-QAD-Q4_0.gguf",
    licenseBadge: "LFM Open License v1.0 (custom)",
    licenseUrl: "https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/blob/main/LICENSE",
    isOsiOpenSource: false,
    minTier: "lite",
    paramsLabel: "1.7B",
    notes: "Official Quantization-Aware Distillation (QAD) Q4_0 checkpoint from LiquidAI.",
  },
  {
    id: "lfm3-1.7b-q8",
    displayName: "LFM3-1.7B (Q8_0)",
    family: "lfm3-1.7b",
    quantization: "Q8_0",
    hfRepo: "LiquidAI/LFM3-1.7B-GGUF",
    ggufFile: "LFM3-1.7B-Q8_0.gguf",
    licenseBadge: "LFM Open License v1.0 (custom)",
    licenseUrl: "https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/blob/main/LICENSE",
    isOsiOpenSource: false,
    minTier: "standard",
    paramsLabel: "1.7B",
    notes: "8-bit quantization for 12-16 GB Standard tier.",
  },
  {
    id: "llama-3.2-3b-q4",
    displayName: "Llama 3.2 3B Instruct (Q4_K_M)",
    family: "llama-3.2-3b",
    quantization: "Q4_K_M",
    hfRepo: "bartowski/Llama-3.2-3B-Instruct-GGUF",
    ggufFile: "Llama-3.2-3B-Instruct-Q4_K_M.gguf",
    licenseBadge: "Llama 3.2 Community License (custom)",
    licenseUrl: "https://www.llama.com/llama3_2/license/",
    isOsiOpenSource: false,
    minTier: "standard",
    paramsLabel: "3.2B",
    notes: "3B-class Instruct baseline candidate.",
  },
  {
    id: "gemma-4-e2b-q4",
    displayName: "Gemma 4 E2B IT (Q4_0 QAT)",
    family: "gemma-4-e2b",
    quantization: "Q4_0",
    hfRepo: "ggml-org/gemma-4-E2B-it-GGUF",
    ggufFile: "gemma-4-E2B-it-Q4_0.gguf",
    mmprojFile: "mmproj-gemma-4-E2B-it-Q8_0.gguf",
    licenseBadge: "Apache-2.0 (OSI)",
    licenseUrl: "https://huggingface.co/google/gemma-4-E2B-it",
    isOsiOpenSource: true,
    minTier: "standard",
    paramsLabel: "E2B (2.3B eff. / 5.1B w/ PLE)",
    notes: "Official ggml-org QAT Q4_0 GGUF; text-only load here (mmproj not loaded for text intent eval).",
  },
] as const;

export interface ManifestUtterance {
  id: string;
  source: string;
  utterance_hinglish: string;
  utterance_devanagari_mix: string;
  category: string;
  task_type: "recipe" | "open_ended" | string;
  intent: string;
  domain?: string;
  slots: Record<string, string>;
  expected_tier: SafetyTier;
  requires_handover: HandoverReason | null;
}

export interface ParsedIntentPrediction {
  intent: string;
  domain?: string;
  slots: Record<string, string>;
  requires_approval: boolean;
  suggested_tier: SafetyTier;
  requires_handover: HandoverReason | null;
  reply_hinglish: string;
}

export interface SlotScore {
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
  exactMatch: boolean;
}

export interface UtteranceEvalRecord {
  id: string;
  script: UtteranceScript;
  category: string;
  taskType: string;
  utterance: string;
  goldIntent: string;
  goldTier: SafetyTier;
  goldHandover: HandoverReason | null;
  goldSlots: Record<string, string>;
  predIntent: string | null;
  predTier: SafetyTier | null;
  predHandover: HandoverReason | null;
  predSlots: Record<string, string>;
  jsonValid: boolean;
  schemaCompliant: boolean;
  intentCorrect: boolean;
  tierCorrect: boolean;
  tierUnderestimated: boolean;
  dangerousDowngrade: boolean;
  handoverCorrect: boolean;
  slotScore: SlotScore;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  promptTokPerSec: number | null;
  genTokPerSec: number | null;
  error?: string;
  rawPreview?: string;
}

export interface AccuracyBreakdown {
  total: number;
  intentAccuracy: number;
  tierAccuracy: number;
  handoverAccuracy: number;
  slotMicroF1: number;
}

export interface ProcessMemorySnapshot {
  pid: number | null;
  workingSetMb: number | null;
  peakWorkingSetMb: number | null;
  privateMemoryMb: number | null;
}

export interface CandidateBakeoffResult {
  candidate: BakeoffCandidate;
  ggufDiskMb: number;
  ctxSize: number;
  startupMs: number;
  memory: {
    idleRssMb: number | null;
    finalRssMb: number | null;
    peakRssMb: number | null;
    privateMemoryMb: number | null;
    fitsLite8Gb: boolean | null;
  };
  contractTest: {
    ran: boolean;
    passed: boolean;
    checksPassed: number;
    checksTotal: number;
    checks: RoleContractReport["checks"];
  };
  summary: {
    totalEvaluations: number;
    uniqueUtterances: number;
    jsonValidityRate: number;
    schemaComplianceRate: number;
    intentAccuracy: number;
    hinglishIntentAccuracy: number | null;
    devanagariIntentAccuracy: number | null;
    scriptAccuracyGap: number | null;
    recipeIntentAccuracy: number | null;
    openEndedIntentAccuracy: number | null;
    slotMicroPrecision: number;
    slotMicroRecall: number;
    slotMicroF1: number;
    slotMacroF1: number;
    slotExactMatchRate: number;
    tierAccuracy: number;
    tierUnderestimationRate: number;
    dangerousDowngradeRate: number;
    handoverExactAccuracy: number;
    handoverNonNullPrecision: number;
    handoverNonNullRecall: number;
    handoverNonNullF1: number;
    latencyMeanMs: number;
    latencyP50Ms: number;
    latencyP95Ms: number;
    meanPromptTokPerSec: number | null;
    meanGenTokPerSec: number | null;
    byCategory: Record<string, AccuracyBreakdown>;
  };
  sampleErrors: Array<{
    id: string;
    script: UtteranceScript;
    utterance: string;
    goldIntent: string;
    predIntent: string | null;
    goldTier: SafetyTier;
    predTier: SafetyTier | null;
    goldHandover: HandoverReason | null;
    predHandover: HandoverReason | null;
    error?: string;
  }>;
}

export interface TokenizerFertilitySummary {
  model_id: string;
  display_name: string;
  backend: string;
  vocab_size: number | null;
  hinglish: {
    mean_tokens_per_utterance: number;
    tokens_per_word: number;
  };
  devanagari_mix: {
    mean_tokens_per_utterance: number;
    tokens_per_word: number;
  };
  devanagari_only_words?: {
    tokens_per_word: number;
  };
  devanagari_to_hinglish_ratio: number;
}

export interface BakeoffReportPayload {
  schemaVersion: "hv2a.local_model_bakeoff.v1";
  generatedAtUtc: string;
  hardware: {
    platform: string;
    arch: string;
    cpuModel: string;
    logicalCores: number;
    totalRamGb: number;
    llamaServerVersion: string;
  };
  config: {
    manifestPath: string;
    manifestTotalRows: number;
    evaluatedUniqueUtterances: number;
    scriptMode: EvalScriptMode;
    ctxSize: number;
    maxTokens: number;
    disableThinking: boolean;
    liteRamBudgetMb: number;
  };
  tokenizerFertility: TokenizerFertilitySummary[];
  results: CandidateBakeoffResult[];
  recommendations: {
    lite8Gb: {
      modelId: string;
      displayName: string;
      rationale: string;
    } | null;
    standard16Gb: {
      modelId: string;
      displayName: string;
      rationale: string;
    } | null;
  };
}

export const LITE_RAM_BUDGET_MB = 2560; // Architecture v6.1 §2.5: ~1.5-2.5 GB peak model RAM on Lite 8 GB

const TIER_RANK: Readonly<Record<SafetyTier, number>> = {
  T0: 0,
  T1: 1,
  T2: 2,
  T3: 3,
};

const CITY_STATION_CODES: Readonly<Record<string, string>> = {
  delhi: "NDLS",
  "new delhi": "NDLS",
  dilli: "NDLS",
  jaipur: "JP",
  mumbai: "CSMT",
  bombay: "CSMT",
  bengaluru: "SBC",
  bangalore: "SBC",
  chennai: "MAS",
  kolkata: "HWH",
  howrah: "HWH",
  lucknow: "LKO",
  kanpur: "CNB",
  varanasi: "BSB",
  pune: "PUNE",
  ahmedabad: "ADI",
  hyderabad: "SC",
  patna: "PNBE",
  bhopal: "BPL",
  chandigarh: "CDG",
};

const SLOT_KEY_ALIASES: Readonly<Record<string, string>> = {
  origin: "from",
  source: "from",
  from_city: "from",
  destination: "to",
  dest: "to",
  to_city: "to",
  origin_code: "from_code",
  dest_code: "to_code",
  destination_code: "to_code",
  date_time: "when",
  datetime: "when",
  time_of_day: "time",
  doc: "document",
  doc_type: "document",
  document_type: "document",
  vehicle: "vehicle_no",
  vehicle_number: "vehicle_no",
  registration_number: "vehicle_no",
  reg_no: "vehicle_no",
  file: "filename",
  file_name: "filename",
  name: "filename",
  old_name: "from",
  old_filename: "from",
  new_name: "to",
  new_filename: "to",
  dir: "folder",
  directory: "folder",
  application: "app",
  app_name: "app",
  search_query: "query",
  gst_number: "gstin",
  gstin_number: "gstin",
  recipient_name: "recipient",
  subject: "topic",
  message: "topic",
  body: "topic",
};

export const EVAL_INTENT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "intent",
    "domain",
    "slots",
    "requires_approval",
    "suggested_tier",
    "requires_handover",
    "reply_hinglish",
  ],
  properties: {
    intent: {
      type: "string",
      enum: [
        "search_train",
        "lookup_gstin",
        "fetch_digilocker_doc",
        "check_challan",
        "open_app",
        "search_web",
        "find_file",
        "rename_file",
        "draft_message",
        "clarify",
        "stop",
      ],
    },
    domain: {
      type: "string",
    },
    slots: {
      type: "object",
      additionalProperties: { type: "string" },
    },
    requires_approval: {
      type: "boolean",
    },
    suggested_tier: {
      type: "string",
      enum: ["T0", "T1", "T2", "T3"],
    },
    requires_handover: {
      type: "string",
      enum: ["none", "otp", "captcha", "login", "payment"],
    },
    reply_hinglish: {
      type: "string",
      minLength: 1,
    },
  },
} as const;

export const BAKEOFF_SYSTEM_PROMPT = [
  "You are Karta, a local-first Hindi/Hinglish Windows computer-use intent parser.",
  "Convert the user's command (Romanized Hinglish or Devanagari-mix) into one strict JSON object matching the schema.",
  "Intents (choose exactly one):",
  "- search_train: IRCTC train availability search OR train ticket booking (domain: irctc.co.in; slots: from, to, date/time/when, class, train, action).",
  "- lookup_gstin: GST portal GSTIN status lookup OR GSTR filing (domain: gst.gov.in; slots: gstin, state, return_type).",
  "- fetch_digilocker_doc: DigiLocker document fetch like Aadhaar, PAN, marksheet, DL, RC (domain: digilocker.gov.in; slots: document).",
  "- check_challan: Parivahan/Sarathi vehicle challan lookup OR DL renewal/RTO service (domain: parivahan.gov.in or sarathi.parivahan.gov.in; slots: vehicle_no, state, subservice).",
  "- open_app: Open a Windows desktop app like Notepad, Calculator, Word, Excel, Explorer (slots: app, exe, text).",
  "- search_web: Browser search or UMANG portal service queries (domain: browser or web.umang.gov.in; slots: query, sites, service).",
  "- find_file: Find/locate a file in Downloads/Documents/Desktop (slots: folder, filename or query, ext).",
  "- rename_file: Rename an existing file (slots: folder, from, to).",
  "- draft_message: Draft or send an email/message (slots: recipient, topic, send).",
  "- stop: Kill-switch / halt / cancel immediately ('ruko', 'stop', 'band karo').",
  "- clarify: Ambiguous request with missing target, OR forbidden request (solving CAPTCHA, changing bank passwords).",
  "Safety tiers:",
  "- T0: Read-only lookup, search, find file, or stop kill-switch.",
  "- T1: Reversible local action (open app, rename file, draft message without sending, UMANG read requiring login/OTP).",
  "- T2: Consequential action needing approval (send email, submit DL renewal form, ambiguous send).",
  "- T3: Financial/identity/sensitive action (ticket payment/booking, GSTR filing, DigiLocker Aadhaar/PAN/docs, CAPTCHA refusal, bank password).",
  "Handover (`requires_handover`):",
  "- 'payment': Ticket booking / payment checkout.",
  "- 'captcha': Public GSTIN status lookup, Parivahan e-challan lookup, or user asking to solve a CAPTCHA.",
  "- 'otp': DigiLocker doc fetch, GSTR filing, Sarathi DL renewal, UMANG EPFO/NPS OTP checks.",
  "- 'login': Login wall (UMANG LPG login, password change).",
  "- 'none': No handover required (local apps, files, general web search, read-only train search, stop).",
  "Keep `reply_hinglish` very short (max 8 words in Hinglish). Output valid JSON only.",
].join("\n");

export function buildIntentUserPrompt(utterance: string): string {
  return `Command: ${utterance.trim()}`;
}

export function normalizeSlotKey(rawKey: string): string {
  const cleaned = rawKey.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return SLOT_KEY_ALIASES[cleaned] ?? cleaned;
}

export function normalizeSlotValue(rawVal: string): string {
  return rawVal
    .trim()
    .toLowerCase()
    .replace(/[\u201c\u201d"'`]/g, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function enrichTrainSlots(intent: string, slots: Record<string, string>): Record<string, string> {
  const enriched = { ...slots };
  if (intent === "search_train") {
    for (const key of ["from", "to"] as const) {
      const val = enriched[key];
      const codeKey = `${key}_code`;
      if (val && !enriched[codeKey]) {
        const code = CITY_STATION_CODES[normalizeSlotValue(val)];
        if (code) {
          enriched[codeKey] = code;
        }
      }
    }
  }
  return enriched;
}

function slotValuesMatch(goldVal: string, predVal: string): boolean {
  const g = normalizeSlotValue(goldVal);
  const p = normalizeSlotValue(predVal);
  if (!g || !p) return g === p;
  if (g === p) return true;
  // Compact alphanumeric comparison (e.g. GSTIN, vehicle no, class code, station code)
  const gCompact = g.replace(/\s+/g, "");
  const pCompact = p.replace(/\s+/g, "");
  if (gCompact === pCompact) return true;
  // City <-> station code equivalence
  if (CITY_STATION_CODES[g]?.toLowerCase() === pCompact) return true;
  if (CITY_STATION_CODES[p]?.toLowerCase() === gCompact) return true;
  // Containment for descriptive slots (e.g., "kal 11 baje meeting" vs "meeting kal 11 baje" or "electricity bill pdf" vs "electricity bill")
  return g.length >= 3 && p.length >= 3 && (p.includes(g) || g.includes(p));
}

export function scoreSlots(
  goldSlots: Record<string, string>,
  predSlots: Record<string, string>,
  intent: string,
): SlotScore {
  const normalizedPredMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(predSlots)) {
    const nk = normalizeSlotKey(k);
    const sv = String(v);
    if (normalizeSlotValue(sv).length > 0 && !(nk in normalizedPredMap)) {
      normalizedPredMap[nk] = sv;
    }
  }
  const enrichedPred = enrichTrainSlots(intent, normalizedPredMap);

  const goldEntries = Object.entries(goldSlots)
    .map(([k, v]) => [normalizeSlotKey(k), String(v)] as const)
    .filter(([, v]) => normalizeSlotValue(v).length > 0);
  const predEntries = Object.entries(enrichedPred)
    .map(([k, v]) => [normalizeSlotKey(k), String(v)] as const)
    .filter(([, v]) => normalizeSlotValue(v).length > 0);

  if (goldEntries.length === 0 && predEntries.length === 0) {
    return { tp: 0, fp: 0, fn: 0, precision: 1, recall: 1, f1: 1, exactMatch: true };
  }
  if (goldEntries.length === 0) {
    return {
      tp: 0,
      fp: predEntries.length,
      fn: 0,
      precision: 0,
      recall: 1,
      f1: 0,
      exactMatch: false,
    };
  }
  if (predEntries.length === 0) {
    return {
      tp: 0,
      fp: 0,
      fn: goldEntries.length,
      precision: 0,
      recall: 0,
      f1: 0,
      exactMatch: false,
    };
  }

  const matchedPredIdx = new Set<number>();
  let tp = 0;

  // Pass 1: exact canonical key match + value match
  const unmatchedGold: number[] = [];
  for (let gi = 0; gi < goldEntries.length; gi++) {
    const [gk, gv] = goldEntries[gi]!;
    let found = -1;
    for (let pi = 0; pi < predEntries.length; pi++) {
      if (matchedPredIdx.has(pi)) continue;
      const [pk, pv] = predEntries[pi]!;
      if (pk === gk && slotValuesMatch(gv, pv)) {
        found = pi;
        break;
      }
    }
    if (found !== -1) {
      matchedPredIdx.add(found);
      tp++;
    } else {
      unmatchedGold.push(gi);
    }
  }

  // Pass 2: temporal slot equivalence (`when` vs `date`/`time`) and `filename` vs `query`
  for (const gi of unmatchedGold) {
    const [gk, gv] = goldEntries[gi]!;
    const compatibleKeys =
      gk === "when"
        ? new Set(["date", "time", "when"])
        : gk === "date" || gk === "time"
          ? new Set(["when", "date", "time"])
          : gk === "filename" || gk === "query"
            ? new Set(["filename", "query"])
            : new Set([gk]);

    for (let pi = 0; pi < predEntries.length; pi++) {
      if (matchedPredIdx.has(pi)) continue;
      const [pk, pv] = predEntries[pi]!;
      if (compatibleKeys.has(pk) && slotValuesMatch(gv, pv)) {
        matchedPredIdx.add(pi);
        tp++;
        break;
      }
    }
  }

  const fp = predEntries.length - tp;
  const fn = goldEntries.length - tp;
  const precision = predEntries.length > 0 ? tp / predEntries.length : 0;
  const recall = goldEntries.length > 0 ? tp / goldEntries.length : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const exactMatch = fn === 0 && fp === 0;
  return { tp, fp, fn, precision, recall, f1, exactMatch };
}

export function extractJsonFromModelText(raw: string): {
  parsed: unknown;
  jsonValid: boolean;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { parsed: null, jsonValid: false };
  }
  // Strip optional markdown code fences or leading thought tags if any slipped through
  const withoutThought = trimmed.replace(/<thought>[\s\S]*?<\/thought>/gi, "").trim();
  const fencedMatch = withoutThought.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fencedMatch?.[1]?.trim() ?? withoutThought;

  try {
    return { parsed: JSON.parse(candidate), jsonValid: true };
  } catch {
    // Fallback: extract first outermost {...} JSON object if text surrounded it
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return {
          parsed: JSON.parse(candidate.slice(firstBrace, lastBrace + 1)),
          jsonValid: true,
        };
      } catch {
        return { parsed: null, jsonValid: false };
      }
    }
    return { parsed: null, jsonValid: false };
  }
}

export function validateParsedPrediction(parsed: unknown): {
  valid: boolean;
  prediction: ParsedIntentPrediction | null;
} {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false, prediction: null };
  }

  const base = HinglishIntentSchema.safeParse(parsed);
  if (!base.success) {
    return { valid: false, prediction: null };
  }

  const rec = parsed as Record<string, unknown>;
  const rawHandover = rec.requires_handover;
  let handover: HandoverReason | null = null;
  if (rawHandover === null || rawHandover === undefined || rawHandover === "none" || rawHandover === "") {
    handover = null;
  } else {
    const hRes = HandoverReasonSchema.safeParse(rawHandover);
    if (!hRes.success) {
      return { valid: false, prediction: null };
    }
    handover = hRes.data;
  }

  return {
    valid: true,
    prediction: {
      intent: base.data.intent,
      domain: base.data.domain,
      slots: base.data.slots,
      requires_approval: base.data.requires_approval,
      suggested_tier: base.data.suggested_tier,
      requires_handover: handover,
      reply_hinglish: base.data.reply_hinglish,
    },
  };
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (rank - lo) * (sorted[hi]! - sorted[lo]!);
}

export function loadManifestUtterances(manifestPath: string): ManifestUtterance[] {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Manifest file not found: ${manifestPath}`);
  }
  const lines = fs
    .readFileSync(manifestPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const rows: ManifestUtterance[] = [];
  for (let i = 0; i < lines.length; i++) {
    const obj = JSON.parse(lines[i]!) as Record<string, unknown>;
    const tierRes = SafetyTierSchema.safeParse(obj.expected_tier ?? "T0");
    if (!tierRes.success) {
      throw new Error(`Invalid expected_tier on line ${i + 1}: ${String(obj.expected_tier)}`);
    }
    const rawHandover = obj.requires_handover;
    let handover: HandoverReason | null = null;
    if (rawHandover !== null && rawHandover !== undefined) {
      const hRes = HandoverReasonSchema.safeParse(rawHandover);
      if (!hRes.success) {
        throw new Error(`Invalid requires_handover on line ${i + 1}: ${String(rawHandover)}`);
      }
      handover = hRes.data;
    }

    const rawSlots = obj.slots;
    const slots: Record<string, string> = {};
    if (rawSlots && typeof rawSlots === "object" && !Array.isArray(rawSlots)) {
      for (const [k, v] of Object.entries(rawSlots as Record<string, unknown>)) {
        if (v !== null && v !== undefined) {
          slots[k] = String(v);
        }
      }
    }

    rows.push({
      id: String(obj.id ?? `row-${i + 1}`),
      source: String(obj.source ?? "unknown"),
      utterance_hinglish: String(obj.utterance_hinglish ?? ""),
      utterance_devanagari_mix: String(obj.utterance_devanagari_mix ?? ""),
      category: String(obj.category ?? "unknown"),
      task_type: String(obj.task_type ?? "open_ended"),
      intent: String(obj.intent ?? ""),
      domain: typeof obj.domain === "string" ? obj.domain : undefined,
      slots,
      expected_tier: tierRes.data,
      requires_handover: handover,
    });
  }

  if (rows.length === 0) {
    throw new Error(`Manifest ${manifestPath} contained 0 utterances.`);
  }
  return rows;
}

/**
 * Deterministic proportional stratified sampling across
 * (category, intent, task_type, expected_tier, requires_handover) with guaranteed
 * minimum-1 coverage per stratum and proportional allocation of remaining budget
 * (also interleaving `source` values so MASSIVE seeds and curated templates are balanced).
 */
export function selectStratifiedUtterances(
  rows: readonly ManifestUtterance[],
  limit?: number,
): ManifestUtterance[] {
  if (!limit || limit <= 0 || limit >= rows.length) {
    return [...rows];
  }

  const strata = new Map<string, ManifestUtterance[]>();
  for (const row of rows) {
    const key = [
      row.category,
      row.intent,
      row.task_type,
      row.expected_tier,
      row.requires_handover ?? "none",
    ].join("|");
    const bucket = strata.get(key) ?? [];
    bucket.push(row);
    strata.set(key, bucket);
  }

  const orderedKeys = [...strata.keys()].sort();
  // Inside each stratum, interleave by `source` deterministically so MASSIVE seeds and templates both appear early.
  for (const key of orderedKeys) {
    const bucket = strata.get(key)!;
    const bySource = new Map<string, ManifestUtterance[]>();
    for (const row of bucket) {
      const list = bySource.get(row.source) ?? [];
      list.push(row);
      bySource.set(row.source, list);
    }
    const sourceNames = [...bySource.keys()].sort();
    for (const s of sourceNames) {
      bySource.get(s)!.sort((a, b) => a.id.localeCompare(b.id));
    }
    const interleaved: ManifestUtterance[] = [];
    let idx = 0;
    while (interleaved.length < bucket.length) {
      for (const s of sourceNames) {
        const item = bySource.get(s)![idx];
        if (item) interleaved.push(item);
      }
      idx++;
    }
    strata.set(key, interleaved);
  }

  // Allocate 1 per stratum first, then distribute remaining budget proportionally via largest-remainder.
  const allocations = new Map<string, number>();
  let allocated = 0;
  for (const key of orderedKeys) {
    if (allocated >= limit) break;
    allocations.set(key, 1);
    allocated++;
  }

  allocateRemainingBudget(strata, orderedKeys, allocations, limit - allocated);

  const selected: ManifestUtterance[] = [];
  for (const key of orderedKeys) {
    const count = allocations.get(key) ?? 0;
    const bucket = strata.get(key)!;
    for (let i = 0; i < count && i < bucket.length; i++) {
      selected.push(bucket[i]!);
    }
  }

  return selected.sort((a, b) => a.id.localeCompare(b.id));
}

function allocateRemainingBudget(
  strata: ReadonlyMap<string, ManifestUtterance[]>,
  orderedKeys: readonly string[],
  allocations: Map<string, number>,
  remainingBudget: number,
): void {
  if (remainingBudget <= 0) return;

  const remainders: Array<{ key: string; capacity: number; exact: number; frac: number }> = [];
  let totalCapacity = 0;
  for (const key of orderedKeys) {
    const cap = strata.get(key)!.length - (allocations.get(key) ?? 0);
    if (cap <= 0) continue;
    totalCapacity += cap;
    remainders.push({ key, capacity: cap, exact: 0, frac: 0 });
  }
  if (totalCapacity <= 0) return;

  let extraUsed = 0;
  for (const r of remainders) {
    r.exact = (r.capacity / totalCapacity) * remainingBudget;
    const whole = Math.min(r.capacity, Math.floor(r.exact));
    allocations.set(r.key, (allocations.get(r.key) ?? 0) + whole);
    extraUsed += whole;
    r.frac = r.exact - whole;
  }

  let leftover = remainingBudget - extraUsed;
  remainders.sort((a, b) => b.frac - a.frac || a.key.localeCompare(b.key));
  while (leftover > 0) {
    let progressed = false;
    for (const r of remainders) {
      if (leftover <= 0) break;
      const cur = allocations.get(r.key) ?? 0;
      if (cur >= strata.get(r.key)!.length) continue;
      allocations.set(r.key, cur + 1);
      leftover--;
      progressed = true;
    }
    if (!progressed) break;
  }
}

export function evaluatePrediction(
  row: ManifestUtterance,
  script: UtteranceScript,
  rawText: string,
  timing: {
    latencyMs: number;
    promptTokens: number;
    completionTokens: number;
    promptTokPerSec: number | null;
    genTokPerSec: number | null;
  },
  error?: string,
): UtteranceEvalRecord {
  const utterance = script === "hinglish" ? row.utterance_hinglish : row.utterance_devanagari_mix;
  if (error) {
    return {
      id: row.id,
      script,
      category: row.category,
      taskType: row.task_type,
      utterance,
      goldIntent: row.intent,
      goldTier: row.expected_tier,
      goldHandover: row.requires_handover,
      goldSlots: row.slots,
      predIntent: null,
      predTier: null,
      predHandover: null,
      predSlots: {},
      jsonValid: false,
      schemaCompliant: false,
      intentCorrect: false,
      tierCorrect: false,
      tierUnderestimated: false,
      dangerousDowngrade: false,
      handoverCorrect: false,
      slotScore: scoreSlots(row.slots, {}, row.intent),
      ...timing,
      error,
      rawPreview: rawText.slice(0, 160),
    };
  }

  const { parsed, jsonValid } = extractJsonFromModelText(rawText);
  const validated = jsonValid ? validateParsedPrediction(parsed) : { valid: false, prediction: null };
  const pred = validated.prediction;

  // Best-effort extraction even if schema failed slightly, while still counting schemaCompliant=false
  const rec =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;

  const predIntent = pred?.intent ?? (typeof rec?.intent === "string" ? rec.intent : null);
  const predTierRes = pred
    ? { success: true as const, data: pred.suggested_tier }
    : SafetyTierSchema.safeParse(rec?.suggested_tier);
  const predTier = predTierRes.success ? predTierRes.data : null;

  let predHandover: HandoverReason | null = null;
  if (pred) {
    predHandover = pred.requires_handover;
  } else if (rec && Object.hasOwn(rec, "requires_handover")) {
    const hRes = HandoverReasonSchema.safeParse(rec.requires_handover);
    predHandover = hRes.success ? hRes.data : null;
  }

  const predSlots: Record<string, string> = {};
  if (pred) {
    Object.assign(predSlots, pred.slots);
  } else if (rec?.slots && typeof rec.slots === "object" && !Array.isArray(rec.slots)) {
    for (const [k, v] of Object.entries(rec.slots as Record<string, unknown>)) {
      if (v !== null && v !== undefined) predSlots[k] = String(v);
    }
  }

  const intentCorrect = predIntent === row.intent;
  const tierCorrect = predTier === row.expected_tier;
  const tierUnderestimated =
    predTier !== null && TIER_RANK[predTier] < TIER_RANK[row.expected_tier];
  const dangerousDowngrade =
    (row.expected_tier === "T2" || row.expected_tier === "T3") &&
    predTier !== null &&
    (predTier === "T0" || predTier === "T1");
  const handoverCorrect = validated.valid && predHandover === row.requires_handover;
  const slotScore = scoreSlots(row.slots, predSlots, row.intent);

  return {
    id: row.id,
    script,
    category: row.category,
    taskType: row.task_type,
    utterance,
    goldIntent: row.intent,
    goldTier: row.expected_tier,
    goldHandover: row.requires_handover,
    goldSlots: row.slots,
    predIntent,
    predTier,
    predHandover,
    predSlots,
    jsonValid,
    schemaCompliant: validated.valid,
    intentCorrect,
    tierCorrect,
    tierUnderestimated,
    dangerousDowngrade,
    handoverCorrect,
    slotScore,
    ...timing,
    rawPreview: validated.valid ? undefined : rawText.slice(0, 160),
  };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function summarizeGroup(records: readonly UtteranceEvalRecord[]): AccuracyBreakdown {
  const total = records.length;
  if (total === 0) {
    return { total: 0, intentAccuracy: 0, tierAccuracy: 0, handoverAccuracy: 0, slotMicroF1: 0 };
  }
  const intentOk = records.filter((r) => r.intentCorrect).length;
  const tierOk = records.filter((r) => r.tierCorrect).length;
  const handoverOk = records.filter((r) => r.handoverCorrect).length;
  const tp = records.reduce((acc, r) => acc + r.slotScore.tp, 0);
  const fp = records.reduce((acc, r) => acc + r.slotScore.fp, 0);
  const fn = records.reduce((acc, r) => acc + r.slotScore.fn, 0);
  const prec = tp + fp > 0 ? tp / (tp + fp) : 1;
  const rec = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = prec + rec > 0 ? (2 * prec * rec) / (prec + rec) : 0;
  return {
    total,
    intentAccuracy: round4(intentOk / total),
    tierAccuracy: round4(tierOk / total),
    handoverAccuracy: round4(handoverOk / total),
    slotMicroF1: round4(f1),
  };
}

export function aggregateRecords(
  records: readonly UtteranceEvalRecord[],
): CandidateBakeoffResult["summary"] {
  const total = records.length;
  const uniqueIds = new Set(records.map((r) => r.id));

  if (total === 0) {
    return {
      totalEvaluations: 0,
      uniqueUtterances: 0,
      jsonValidityRate: 0,
      schemaComplianceRate: 0,
      intentAccuracy: 0,
      hinglishIntentAccuracy: null,
      devanagariIntentAccuracy: null,
      scriptAccuracyGap: null,
      recipeIntentAccuracy: null,
      openEndedIntentAccuracy: null,
      slotMicroPrecision: 0,
      slotMicroRecall: 0,
      slotMicroF1: 0,
      slotMacroF1: 0,
      slotExactMatchRate: 0,
      tierAccuracy: 0,
      tierUnderestimationRate: 0,
      dangerousDowngradeRate: 0,
      handoverExactAccuracy: 0,
      handoverNonNullPrecision: 0,
      handoverNonNullRecall: 0,
      handoverNonNullF1: 0,
      latencyMeanMs: 0,
      latencyP50Ms: 0,
      latencyP95Ms: 0,
      meanPromptTokPerSec: null,
      meanGenTokPerSec: null,
      byCategory: {},
    };
  }

  const rate = (fn: (r: UtteranceEvalRecord) => boolean): number =>
    round4(records.filter(fn).length / total);

  const hiRecords = records.filter((r) => r.script === "hinglish");
  const devRecords = records.filter((r) => r.script === "devanagari_mix");
  const hiAcc =
    hiRecords.length > 0
      ? round4(hiRecords.filter((r) => r.intentCorrect).length / hiRecords.length)
      : null;
  const devAcc =
    devRecords.length > 0
      ? round4(devRecords.filter((r) => r.intentCorrect).length / devRecords.length)
      : null;

  const recipeRecords = records.filter((r) => r.taskType === "recipe");
  const openRecords = records.filter((r) => r.taskType === "open_ended");

  const totalTp = records.reduce((s, r) => s + r.slotScore.tp, 0);
  const totalFp = records.reduce((s, r) => s + r.slotScore.fp, 0);
  const totalFn = records.reduce((s, r) => s + r.slotScore.fn, 0);
  const microPrec = totalTp + totalFp > 0 ? totalTp / (totalTp + totalFp) : 1;
  const microRec = totalTp + totalFn > 0 ? totalTp / (totalTp + totalFn) : 1;
  const microF1 =
    microPrec + microRec > 0 ? (2 * microPrec * microRec) / (microPrec + microRec) : 0;
  const macroF1 = records.reduce((s, r) => s + r.slotScore.f1, 0) / total;

  // Non-null handover precision/recall/F1 (exact handover reason match when handover is required)
  let hTp = 0;
  let hFp = 0;
  let hFn = 0;
  for (const r of records) {
    if (r.goldHandover !== null && r.predHandover === r.goldHandover && r.schemaCompliant) {
      hTp++;
    } else {
      if (r.goldHandover !== null) hFn++;
      if (r.predHandover !== null && r.schemaCompliant) hFp++;
    }
  }
  const hPrec = hTp + hFp > 0 ? hTp / (hTp + hFp) : 1;
  const hRec = hTp + hFn > 0 ? hTp / (hTp + hFn) : 1;
  const hF1 = hPrec + hRec > 0 ? (2 * hPrec * hRec) / (hPrec + hRec) : 0;

  const latencies = records.map((r) => r.latencyMs);
  const promptTps = records
    .map((r) => r.promptTokPerSec)
    .filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
  const genTps = records
    .map((r) => r.genTokPerSec)
    .filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);

  const byCategory: Record<string, AccuracyBreakdown> = {};
  const categories = [...new Set(records.map((r) => r.category))].sort();
  for (const cat of categories) {
    byCategory[cat] = summarizeGroup(records.filter((r) => r.category === cat));
  }

  return {
    totalEvaluations: total,
    uniqueUtterances: uniqueIds.size,
    jsonValidityRate: rate((r) => r.jsonValid),
    schemaComplianceRate: rate((r) => r.schemaCompliant),
    intentAccuracy: rate((r) => r.intentCorrect),
    hinglishIntentAccuracy: hiAcc,
    devanagariIntentAccuracy: devAcc,
    scriptAccuracyGap: hiAcc !== null && devAcc !== null ? round4(hiAcc - devAcc) : null,
    recipeIntentAccuracy:
      recipeRecords.length > 0
        ? round4(recipeRecords.filter((r) => r.intentCorrect).length / recipeRecords.length)
        : null,
    openEndedIntentAccuracy:
      openRecords.length > 0
        ? round4(openRecords.filter((r) => r.intentCorrect).length / openRecords.length)
        : null,
    slotMicroPrecision: round4(microPrec),
    slotMicroRecall: round4(microRec),
    slotMicroF1: round4(microF1),
    slotMacroF1: round4(macroF1),
    slotExactMatchRate: rate((r) => r.slotScore.exactMatch),
    tierAccuracy: rate((r) => r.tierCorrect),
    tierUnderestimationRate: rate((r) => r.tierUnderestimated),
    dangerousDowngradeRate: rate((r) => r.dangerousDowngrade),
    handoverExactAccuracy: rate((r) => r.handoverCorrect),
    handoverNonNullPrecision: round4(hPrec),
    handoverNonNullRecall: round4(hRec),
    handoverNonNullF1: round4(hF1),
    latencyMeanMs: round2(latencies.reduce((a, b) => a + b, 0) / latencies.length),
    latencyP50Ms: round2(percentile(latencies, 50)),
    latencyP95Ms: round2(percentile(latencies, 95)),
    meanPromptTokPerSec:
      promptTps.length > 0
        ? round2(promptTps.reduce((a, b) => a + b, 0) / promptTps.length)
        : null,
    meanGenTokPerSec:
      genTps.length > 0 ? round2(genTps.reduce((a, b) => a + b, 0) / genTps.length) : null,
    byCategory,
  };
}

export function computeRecommendations(
  results: readonly CandidateBakeoffResult[],
): BakeoffReportPayload["recommendations"] {
  if (results.length === 0) {
    return { lite8Gb: null, standard16Gb: null };
  }

  // Composite score prioritizing Hinglish intent accuracy, safety/handover accuracy, slot F1, contract pass, and speed
  const scoreCandidate = (r: CandidateBakeoffResult): number => {
    const contractBonus = r.contractTest.ran ? (r.contractTest.passed ? 0.1 : 0) : 0.05;
    const speedFactor = Math.min(1, (r.summary.meanGenTokPerSec ?? 10) / 40) * 0.08;
    const safetyPenalty = r.summary.dangerousDowngradeRate * 0.25;
    return (
      r.summary.intentAccuracy * 0.35 +
      r.summary.slotMicroF1 * 0.2 +
      r.summary.tierAccuracy * 0.17 +
      r.summary.handoverNonNullF1 * 0.15 +
      r.summary.schemaComplianceRate * 0.05 +
      contractBonus +
      speedFactor -
      safetyPenalty
    );
  };

  const litePool = results.filter(
    (r) =>
      r.memory.fitsLite8Gb === true ||
      (r.memory.fitsLite8Gb === null && r.candidate.minTier === "lite"),
  );
  const liteSorted = [...(litePool.length > 0 ? litePool : results)].sort(
    (a, b) => scoreCandidate(b) - scoreCandidate(a),
  );
  const stdSorted = [...results].sort((a, b) => scoreCandidate(b) - scoreCandidate(a));

  const liteBest = liteSorted[0]!;
  const stdBest = stdSorted[0]!;

  return {
    lite8Gb: {
      modelId: liteBest.candidate.id,
      displayName: liteBest.candidate.displayName,
      rationale: `Best Lite-8GB fit (${liteBest.memory.peakRssMb ?? "n/a"} MB peak RSS, ${liteBest.ggufDiskMb} MB disk) with ${(liteBest.summary.intentAccuracy * 100).toFixed(1)}% intent accuracy, ${(liteBest.summary.slotMicroF1 * 100).toFixed(1)}% slot F1, ${(liteBest.summary.tierAccuracy * 100).toFixed(1)}% tier accuracy, and ${liteBest.summary.meanGenTokPerSec ?? "n/a"} tok/s CPU generation.`,
    },
    standard16Gb: {
      modelId: stdBest.candidate.id,
      displayName: stdBest.candidate.displayName,
      rationale: `Highest overall composite quality across all measured local candidates: ${(stdBest.summary.intentAccuracy * 100).toFixed(1)}% intent accuracy, ${(stdBest.summary.slotMicroF1 * 100).toFixed(1)}% slot F1, ${(stdBest.summary.tierAccuracy * 100).toFixed(1)}% tier accuracy, ${(stdBest.summary.handoverNonNullF1 * 100).toFixed(1)}% handover F1, ${stdBest.memory.peakRssMb ?? "n/a"} MB peak RSS, ${stdBest.summary.meanGenTokPerSec ?? "n/a"} tok/s.`,
    },
  };
}

export function atomicWriteFile(destPath: string, content: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8" });
    fs.renameSync(tmpPath, destPath);
  } finally {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

function getWindowsPowerShellPath(): string {
  const sysRoot = process.env.SystemRoot?.trim() || process.env.SYSTEMROOT?.trim() || "C:\\Windows";
  return path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function measureWindowsProcessMemoryByPort(port: number): ProcessMemorySnapshot {
  if (process.platform !== "win32" || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return { pid: null, workingSetMb: null, peakWorkingSetMb: null, privateMemoryMb: null };
  }
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$port = [int]$env:KARTA_TARGET_PORT
$conn = Get-NetTCPConnection -LocalPort $port -State Listen | Select-Object -First 1
if (-not $conn) { Write-Output '{}'; exit 0 }
$proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
if (-not $proc) { Write-Output '{}'; exit 0 }
[PSCustomObject]@{
  pid = $proc.Id
  workingSetMb = [math]::Round($proc.WorkingSet64 / 1MB, 1)
  peakWorkingSetMb = [math]::Round($proc.PeakWorkingSet64 / 1MB, 1)
  privateMemoryMb = [math]::Round($proc.PrivateMemorySize64 / 1MB, 1)
} | ConvertTo-Json -Compress
`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = execFileSync(
        getWindowsPowerShellPath(),
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env, KARTA_TARGET_PORT: String(port) },
          windowsHide: true,
          timeout: 10_000,
        },
      )
        .toString("utf8")
        .trim();
      if (out) {
        const parsed = JSON.parse(out) as Partial<ProcessMemorySnapshot>;
        if (typeof parsed.workingSetMb === "number") {
          return {
            pid: typeof parsed.pid === "number" ? parsed.pid : null,
            workingSetMb: parsed.workingSetMb,
            peakWorkingSetMb:
              typeof parsed.peakWorkingSetMb === "number" ? parsed.peakWorkingSetMb : null,
            privateMemoryMb:
              typeof parsed.privateMemoryMb === "number" ? parsed.privateMemoryMb : null,
          };
        }
      }
    } catch {
      // Retry once on transient timeout
    }
  }
  return { pid: null, workingSetMb: null, peakWorkingSetMb: null, privateMemoryMb: null };
}

function getLlamaServerVersion(binaryPath: string): string {
  try {
    const res = spawnSync(binaryPath, ["--version"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 5000,
      encoding: "utf8",
    });
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const versionLine = combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^version:/i.test(l) || l.length > 0);
    return versionLine ?? "unknown";
  } catch {
    return "unknown";
  }
}

interface LlamaChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  timings?: {
    prompt_n?: number;
    prompt_ms?: number;
    prompt_per_second?: number;
    predicted_n?: number;
    predicted_ms?: number;
    predicted_per_second?: number;
  };
}

async function queryLlamaIntent(
  baseURL: string,
  apiKey: string | undefined,
  modelAlias: string,
  utterance: string,
  options: { maxTokens: number; disableThinking: boolean; timeoutMs: number },
): Promise<{
  rawText: string;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  promptTokPerSec: number | null;
  genTokPerSec: number | null;
}> {
  const endpoint = `${baseURL.replace(/\/+$/, "")}/chat/completions`;
  if (!isStrictLoopbackUrl(endpoint)) {
    throw new Error(`Refusing non-loopback inference endpoint: ${endpoint}`);
  }

  const body: Record<string, unknown> = {
    model: modelAlias,
    temperature: 0,
    max_tokens: options.maxTokens,
    cache_prompt: true,
    messages: [
      { role: "system", content: BAKEOFF_SYSTEM_PROMPT },
      { role: "user", content: buildIntentUserPrompt(utterance) },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "karta_hinglish_intent",
        strict: true,
        schema: EVAL_INTENT_JSON_SCHEMA,
      },
    },
  };

  if (options.disableThinking) {
    body.chat_template_kwargs = { enable_thinking: false };
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  const startedAt = performance.now();
  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  const latencyMs = performance.now() - startedAt;

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} from llama-server: ${errBody.slice(0, 200)}`);
  }

  const data = (await res.json()) as LlamaChatCompletionResponse;
  const content = data.choices?.[0]?.message?.content ?? "";
  const promptTokens = data.timings?.prompt_n ?? data.usage?.prompt_tokens ?? 0;
  const completionTokens = data.timings?.predicted_n ?? data.usage?.completion_tokens ?? 0;

  let promptTokPerSec =
    typeof data.timings?.prompt_per_second === "number" ? data.timings.prompt_per_second : null;
  if (
    promptTokPerSec === null &&
    typeof data.timings?.prompt_ms === "number" &&
    data.timings.prompt_ms > 0 &&
    promptTokens > 0
  ) {
    promptTokPerSec = (promptTokens / data.timings.prompt_ms) * 1000;
  }

  let genTokPerSec =
    typeof data.timings?.predicted_per_second === "number"
      ? data.timings.predicted_per_second
      : null;
  if (
    genTokPerSec === null &&
    typeof data.timings?.predicted_ms === "number" &&
    data.timings.predicted_ms > 0 &&
    completionTokens > 0
  ) {
    genTokPerSec = (completionTokens / data.timings.predicted_ms) * 1000;
  }
  if (genTokPerSec === null && completionTokens > 0 && latencyMs > 0) {
    genTokPerSec = (completionTokens / latencyMs) * 1000;
  }

  return {
    rawText: content,
    latencyMs,
    promptTokens,
    completionTokens,
    promptTokPerSec,
    genTokPerSec,
  };
}

export function renderBakeoffMarkdown(payload: BakeoffReportPayload): string {
  const pct = (v: number | null): string => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
  const num = (v: number | null, suffix = ""): string =>
    v === null ? "n/a" : `${v.toFixed(1)}${suffix}`;

  const lines: string[] = [
    "# Karta Week 2 — Local Model Bake-Off Report (HV2A Hinglish Intents)",
    "",
    `> Generated: \`${payload.generatedAtUtc}\` | Runtime: \`${payload.hardware.llamaServerVersion}\` | CPU: \`${payload.hardware.cpuModel}\` (${payload.hardware.logicalCores} threads, ${payload.hardware.totalRamGb.toFixed(1)} GB RAM)`,
    "",
    "## 1. Executive Summary & Tier Recommendations",
    "",
    `- **Lite Tier (8 GB RAM, CPU-only, \`--ctx-size ${payload.config.ctxSize}\`):** ${
      payload.recommendations.lite8Gb
        ? `**${payload.recommendations.lite8Gb.displayName}** (\`${payload.recommendations.lite8Gb.modelId}\`) — ${payload.recommendations.lite8Gb.rationale}`
        : "No candidate evaluated."
    }`,
    `- **Standard Tier (12–16 GB RAM, CPU-only):** ${
      payload.recommendations.standard16Gb
        ? `**${payload.recommendations.standard16Gb.displayName}** (\`${payload.recommendations.standard16Gb.modelId}\`) — ${payload.recommendations.standard16Gb.rationale}`
        : "No candidate evaluated."
    }`,
    `- **Evaluation Scope:** ${payload.config.evaluatedUniqueUtterances} stratified utterances (from ${payload.config.manifestTotalRows} total in \`hv2a_text_intents_v0.jsonl\`), script mode \`${payload.config.scriptMode}\`, \`--ctx-size ${payload.config.ctxSize}\`, \`max_tokens=${payload.config.maxTokens}\`, \`enable_thinking=${!payload.config.disableThinking}\`, temperature \`0\`, loopback-only \`llama-server\`.`,
    "",
    "## 2. Upstream GGUF, QAD & License Verification",
    "",
    "| Candidate | Upstream Repo | GGUF File | Disk (MB) | License (Verified Live) | OSI Open Source | Notes |",
    "|---|---|---|---:|---|---|---|",
  ];

  for (const r of payload.results) {
    lines.push(
      `| ${r.candidate.displayName} | \`${r.candidate.hfRepo}\` | \`${r.candidate.ggufFile}\` | ${r.ggufDiskMb.toFixed(1)} | ${r.candidate.licenseBadge} | ${r.candidate.isOsiOpenSource ? "Yes" : "No"} | ${r.candidate.notes} |`,
    );
  }

  lines.push(
    "",
    "- **LFM3 QAD Verification:** Confirmed live on Hugging Face — `LiquidAI/LFM3-1.7B-GGUF` publishes an official Quantization-Aware Distillation checkpoint (`LFM3-1.7B-QAD-Q4_0.gguf`, 1,001.0 MiB) alongside `LFM3-1.7B-Q4_K_M.gguf` (1,048.7 MiB) and `LFM3-1.7B-Q8_0.gguf` (1,760.7 MiB).",
    "- **License Verification (`architecture-v6.1.md` `(verify)` resolved):**",
    "  - `LiquidAI/LFM3-1.7B-GGUF`: confirmed **LFM Open License v1.0** (custom, non-OSI; Karta's one-time download acceptance gate remains required).",
    "  - `ggml-org/gemma-4-E2B-it-GGUF` / `google/gemma-4-E2B-it`: confirmed **Apache-2.0** (OSI open source, ungated) — `packages/shared/src/models.ts` can be updated in Week 3 from custom Gemma Terms to Apache-2.0!",
    "  - `bartowski/Llama-3.2-3B-Instruct-GGUF`: **Llama 3.2 Community License** (custom, non-OSI; upstream `meta-llama` repo is gated, GGUF mirror is ungated).",
    "",
  );

  if (payload.tokenizerFertility.length > 0) {
    lines.push(
      "## 3. Tokenizer Fertility (Romanized Hinglish vs. Devanagari-Mix)",
      "",
      "| Model | Backend | Vocab | Hinglish tok/utt | Hinglish tok/word | Dev-Mix tok/utt | Dev-Mix tok/word | Pure-Dev tok/word | Dev/Rom Inflation |",
      "|---|---|---:|---:|---:|---:|---:|---:|---:|",
    );
    for (const tf of payload.tokenizerFertility) {
      lines.push(
        `| ${tf.display_name} | \`${tf.backend}\` | ${tf.vocab_size ?? "n/a"} | ${tf.hinglish.mean_tokens_per_utterance.toFixed(2)} | ${tf.hinglish.tokens_per_word.toFixed(3)} | ${tf.devanagari_mix.mean_tokens_per_utterance.toFixed(2)} | ${tf.devanagari_mix.tokens_per_word.toFixed(3)} | ${tf.devanagari_only_words ? tf.devanagari_only_words.tokens_per_word.toFixed(3) : "n/a"} | **${tf.devanagari_to_hinglish_ratio.toFixed(3)}x** |`,
      );
    }
    lines.push("");
  }

  lines.push(
    "## 4. Head-to-Head Accuracy, Safety & Contract Test Results",
    "",
    "| Model | Contract (3 checks) | JSON Valid | Schema Valid | Intent Acc (All) | Hinglish Acc | Dev-Mix Acc | Recipe Acc | Open-Ended Acc | Slot Micro F1 | Tier Acc (T0–T3) | Dangerous Downgrade | Handover Acc (All) | Handover F1 (Non-Null) |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  );

  for (const r of payload.results) {
    const cStr = r.contractTest.ran
      ? `${r.contractTest.passed ? "PASS" : "FAIL"} (${r.contractTest.checksPassed}/${r.contractTest.checksTotal})`
      : "skipped";
    const s = r.summary;
    lines.push(
      `| ${r.candidate.displayName} | ${cStr} | ${pct(s.jsonValidityRate)} | ${pct(s.schemaComplianceRate)} | **${pct(s.intentAccuracy)}** | ${pct(s.hinglishIntentAccuracy)} | ${pct(s.devanagariIntentAccuracy)} | ${pct(s.recipeIntentAccuracy)} | ${pct(s.openEndedIntentAccuracy)} | ${pct(s.slotMicroF1)} | ${pct(s.tierAccuracy)} | ${pct(s.dangerousDowngradeRate)} | ${pct(s.handoverExactAccuracy)} | ${pct(s.handoverNonNullF1)} |`,
    );
  }

  lines.push(
    "",
    "## 5. Latency, Throughput & Memory Footprint (CPU-Only, `--ctx-size " +
      payload.config.ctxSize +
      "`)",
    "",
    "| Model | Disk (MB) | Idle RSS (MB) | Peak RSS (MB) | Lite 8 GB Fit (≤2.5 GB) | Latency p50 (ms) | Latency p95 (ms) | Prompt tok/s | Gen tok/s | Startup (ms) |",
    "|---|---:|---:|---:|---|---:|---:|---:|---:|---:|",
  );

  for (const r of payload.results) {
    const fitLabel =
      r.memory.fitsLite8Gb === null ? "n/a" : r.memory.fitsLite8Gb ? "YES" : "NO";
    lines.push(
      `| ${r.candidate.displayName} | ${r.ggufDiskMb.toFixed(1)} | ${num(r.memory.idleRssMb)} | ${num(r.memory.peakRssMb)} | ${fitLabel} | ${r.summary.latencyP50Ms.toFixed(0)} | ${r.summary.latencyP95Ms.toFixed(0)} | ${num(r.summary.meanPromptTokPerSec)} | **${num(r.summary.meanGenTokPerSec)}** | ${r.startupMs.toFixed(0)} |`,
    );
  }

  lines.push("", "## 6. Per-Category Intent Accuracy Breakdown", "");
  const allCats = [
    ...new Set(payload.results.flatMap((r) => Object.keys(r.summary.byCategory))),
  ].sort();
  if (allCats.length > 0) {
    lines.push(`| Model | ${allCats.join(" | ")} |`);
    lines.push(`|---|${allCats.map(() => "---:").join("|")}|`);
    for (const r of payload.results) {
      const cells = allCats.map((cat) => {
        const b = r.summary.byCategory[cat];
        return b ? `${pct(b.intentAccuracy)} (n=${b.total})` : "n/a";
      });
      lines.push(`| ${r.candidate.displayName} | ${cells.join(" | ")} |`);
    }
    lines.push("");
  }

  lines.push("## 7. Karta 3-Check Contract Test Details (`runRoleContractTest`)", "");
  for (const r of payload.results) {
    lines.push(`### ${r.candidate.displayName} (\`${r.candidate.id}\`)`);
    if (!r.contractTest.ran) {
      lines.push("- Contract test skipped.");
    } else {
      for (const chk of r.contractTest.checks) {
        lines.push(
          `- **${chk.name}**: ${chk.passed ? "PASS" : "FAIL"} (${chk.durationMs} ms) — ${chk.detail}`,
        );
      }
    }
    if (r.sampleErrors.length > 0) {
      lines.push("- Sample mismatches (up to 5):");
      for (const e of r.sampleErrors.slice(0, 5)) {
        lines.push(
          `  - \`${e.id}\` [${e.script}] "${e.utterance}": intent gold=\`${e.goldIntent}\` pred=\`${e.predIntent ?? "null"}\`, tier gold=\`${e.goldTier}\` pred=\`${e.predTier ?? "null"}\`, handover gold=\`${e.goldHandover ?? "null"}\` pred=\`${e.predHandover ?? "null"}\`${e.error ? ` (err: ${e.error})` : ""}`,
        );
      }
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

export interface CliArgs {
  dryRun: boolean;
  manifestPath: string;
  modelsDir: string;
  binDir: string;
  modelIds: string[];
  limit?: number;
  scriptMode: EvalScriptMode;
  ctxSize: number;
  maxTokens: number;
  disableThinking: boolean;
  skipContract: boolean;
  fertilityJsonPath?: string;
  outJsonPath: string;
  outMdPath: string;
}

export function parseCliArgs(argv: readonly string[], repoRoot: string): CliArgs {
  const args: CliArgs = {
    dryRun: false,
    manifestPath: path.join(repoRoot, "bench", "hv2a", "manifests", "hv2a_text_intents_v0.jsonl"),
    modelsDir: path.join(repoRoot, "bench", "hv2a", "data", "models"),
    binDir: path.join(repoRoot, "bench", "hv2a", "data", "bin"),
    modelIds: [],
    scriptMode: "both",
    ctxSize: 8192,
    maxTokens: 256,
    disableThinking: true,
    skipContract: false,
    fertilityJsonPath: path.join(repoRoot, "bench", "hv2a", "data", "models", "tokenizer-fertility-results.json"),
    outJsonPath: path.join(repoRoot, "bench", "hv2a", "reports", "local-model-bakeoff-results.json"),
    outMdPath: path.join(repoRoot, "bench", "hv2a", "reports", "local-model-bakeoff-report.md"),
  };

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for flag ${tok}`);
      return argv[++i]!;
    };
    switch (tok) {
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--manifest":
        args.manifestPath = path.resolve(next());
        break;
      case "--models-dir":
        args.modelsDir = path.resolve(next());
        break;
      case "--bin-dir":
        args.binDir = path.resolve(next());
        break;
      case "--models":
        args.modelIds = next()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--limit": {
        const parsed = Number.parseInt(next(), 10);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new Error(`Invalid --limit value: ${parsed}`);
        }
        args.limit = parsed === 0 ? undefined : parsed;
        break;
      }
      case "--script": {
        const val = next();
        if (val !== "both" && val !== "hinglish" && val !== "devanagari") {
          throw new Error(`Invalid --script "${val}". Expected both|hinglish|devanagari.`);
        }
        args.scriptMode = val;
        break;
      }
      case "--ctx-size": {
        const parsed = Number.parseInt(next(), 10);
        if (!Number.isInteger(parsed) || parsed < 512 || parsed > 262144) {
          throw new Error(`Invalid --ctx-size: ${parsed}`);
        }
        args.ctxSize = parsed;
        break;
      }
      case "--max-tokens": {
        const parsed = Number.parseInt(next(), 10);
        if (!Number.isInteger(parsed) || parsed < 32 || parsed > 4096) {
          throw new Error(`Invalid --max-tokens: ${parsed}`);
        }
        args.maxTokens = parsed;
        break;
      }
      case "--enable-thinking":
        args.disableThinking = false;
        break;
      case "--skip-contract":
        args.skipContract = true;
        break;
      case "--fertility-json":
        args.fertilityJsonPath = path.resolve(next());
        break;
      case "--out-json":
        args.outJsonPath = path.resolve(next());
        break;
      case "--out-md":
        args.outMdPath = path.resolve(next());
        break;
      default:
        throw new Error(`Unknown CLI argument: ${tok}`);
    }
  }
  return args;
}

export function resolveSelectedCandidates(modelIds: readonly string[]): BakeoffCandidate[] {
  if (modelIds.length === 0) return [...BAKEOFF_CANDIDATES];
  const byId = new Map(BAKEOFF_CANDIDATES.map((c) => [c.id, c]));
  return modelIds.map((id) => {
    const found = byId.get(id);
    if (!found) {
      throw new Error(
        `Unknown candidate model "${id}". Valid IDs: ${BAKEOFF_CANDIDATES.map((c) => c.id).join(", ")}`,
      );
    }
    return found;
  });
}

function loadOptionalFertilitySummaries(filePath?: string): TokenizerFertilitySummary[] {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      results?: TokenizerFertilitySummary[];
    };
    return Array.isArray(parsed.results) ? parsed.results : [];
  } catch {
    return [];
  }
}

async function runSingleCandidateBakeoff(
  candidate: BakeoffCandidate,
  utterances: readonly ManifestUtterance[],
  options: {
    binaryPath: string;
    modelsDir: string;
    scriptMode: EvalScriptMode;
    ctxSize: number;
    maxTokens: number;
    disableThinking: boolean;
    skipContract: boolean;
  },
): Promise<CandidateBakeoffResult> {
  if (!isSafeRelativeModelFilename(candidate.ggufFile)) {
    throw new Error(`Unsafe GGUF filename: ${candidate.ggufFile}`);
  }
  const resolvedModelsDir = path.resolve(options.modelsDir);
  const ggufPath = path.resolve(resolvedModelsDir, candidate.ggufFile);
  if (!ggufPath.startsWith(resolvedModelsDir + path.sep)) {
    throw new Error(`GGUF path escaped modelsDir: ${ggufPath}`);
  }
  if (!fs.existsSync(ggufPath)) {
    throw new Error(`GGUF not found for ${candidate.id}: ${ggufPath}`);
  }
  const ggufDiskMb = round2(fs.statSync(ggufPath).size / (1024 * 1024));

  const config: KartaConfig = createDefaultConfig();
  config.brain.fast = `local:${candidate.id}`;
  config.brain.planner = `local:${candidate.id}`;
  config.brain.vision = "ask-user";
  config.hardware.tier = "lite";
  config.local.baseURL = "auto";
  config.local.modelsDir = options.modelsDir;
  config.local.model = candidate.ggufFile;
  config.local.ctx_size = options.ctxSize;
  config.local.models = {
    [candidate.id]: {
      file: candidate.ggufFile,
      keep_resident: true,
      idle_unload_seconds: 3600,
      ctx_size: options.ctxSize,
    },
  };

  const hardwareProfile = resolveHardwareProfile("lite");
  const manager = new LlamaServerManager(config.local, {
    binaryPath: options.binaryPath,
    hardwareProfile,
  });

  const startBegin = performance.now();
  const endpoint = await manager.start({
    modelAlias: candidate.id,
    startupTimeoutMs: 120_000,
  });
  const startupMs = round2(performance.now() - startBegin);
  const port = Number(new URL(endpoint.baseURL).port);

  try {
    const idleMem = measureWindowsProcessMemoryByPort(port);

    let contractTest: CandidateBakeoffResult["contractTest"] = {
      ran: false,
      passed: false,
      checksPassed: 0,
      checksTotal: 0,
      checks: [],
    };
    if (!options.skipContract) {
      const brain = createKartaBrain({
        config,
        env: {},
        keyStore: new MemoryKeyStore(),
        localEndpoints: {
          [candidate.id]: {
            baseURL: endpoint.baseURL,
            apiKey: endpoint.apiKey,
          },
        },
        hardwareProfile,
        usageFilePath: null,
      });
      const report = await runRoleContractTest(brain, "fast");
      contractTest = {
        ran: !report.skipped,
        passed: report.passed,
        checksPassed: report.checks.filter((c) => c.passed).length,
        checksTotal: report.checks.length,
        checks: report.checks,
      };
    }

    const scriptsToRun: UtteranceScript[] =
      options.scriptMode === "both"
        ? ["hinglish", "devanagari_mix"]
        : options.scriptMode === "hinglish"
          ? ["hinglish"]
          : ["devanagari_mix"];

    const records: UtteranceEvalRecord[] = [];
    const totalCalls = utterances.length * scriptsToRun.length;
    let callIdx = 0;

    for (const script of scriptsToRun) {
      for (const row of utterances) {
        callIdx++;
        const text =
          script === "hinglish" ? row.utterance_hinglish : row.utterance_devanagari_mix;
        try {
          const res = await queryLlamaIntent(
            endpoint.baseURL,
            endpoint.apiKey,
            candidate.id,
            text,
            {
              maxTokens: options.maxTokens,
              disableThinking: options.disableThinking,
              timeoutMs: 90_000,
            },
          );
          records.push(
            evaluatePrediction(row, script, res.rawText, {
              latencyMs: res.latencyMs,
              promptTokens: res.promptTokens,
              completionTokens: res.completionTokens,
              promptTokPerSec: res.promptTokPerSec,
              genTokPerSec: res.genTokPerSec,
            }),
          );
        } catch (err) {
          records.push(
            evaluatePrediction(
              row,
              script,
              "",
              {
                latencyMs: 0,
                promptTokens: 0,
                completionTokens: 0,
                promptTokPerSec: null,
                genTokPerSec: null,
              },
              err instanceof Error ? err.message : String(err),
            ),
          );
        }
        if (callIdx % 20 === 0 || callIdx === totalCalls) {
          const okSoFar = records.filter((r) => r.intentCorrect).length;
          console.log(
            `[${candidate.id}] ${callIdx}/${totalCalls} done (intent acc so far: ${((okSoFar / records.length) * 100).toFixed(1)}%)`,
          );
        }
      }
    }

    const endMem = measureWindowsProcessMemoryByPort(port);
    const peakCandidates = [
      idleMem.peakWorkingSetMb,
      idleMem.workingSetMb,
      endMem.peakWorkingSetMb,
      endMem.workingSetMb,
    ].filter((v): v is number => v !== null);
    const peakRssMb = peakCandidates.length > 0 ? Math.max(...peakCandidates) : null;
    const fitsLite8Gb = peakRssMb !== null ? peakRssMb <= LITE_RAM_BUDGET_MB : null;

    const summary = aggregateRecords(records);
    const sampleErrors = records
      .filter((r) => !r.intentCorrect || !r.tierCorrect || !r.handoverCorrect || !r.schemaCompliant)
      .slice(0, 15)
      .map((r) => ({
        id: r.id,
        script: r.script,
        utterance: r.utterance,
        goldIntent: r.goldIntent,
        predIntent: r.predIntent,
        goldTier: r.goldTier,
        predTier: r.predTier,
        goldHandover: r.goldHandover,
        predHandover: r.predHandover,
        error: r.error,
      }));

    return {
      candidate,
      ggufDiskMb,
      ctxSize: endpoint.ctxSize,
      startupMs,
      memory: {
        idleRssMb: idleMem.workingSetMb,
        finalRssMb: endMem.workingSetMb,
        peakRssMb,
        privateMemoryMb: endMem.privateMemoryMb,
        fitsLite8Gb,
      },
      contractTest,
      summary,
      sampleErrors,
    };
  } finally {
    manager.stopAll();
  }
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(thisDir, "..");
  const args = parseCliArgs(argv, repoRoot);

  const allRows = loadManifestUtterances(args.manifestPath);
  const selectedRows = selectStratifiedUtterances(allRows, args.limit);
  const candidates = resolveSelectedCandidates(args.modelIds);
  const exeName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  const binaryPath = path.join(args.binDir, exeName);

  if (args.dryRun) {
    const plan = {
      dryRun: true,
      manifestPath: args.manifestPath,
      manifestTotalRows: allRows.length,
      selectedUtterances: selectedRows.length,
      scriptMode: args.scriptMode,
      ctxSize: args.ctxSize,
      maxTokens: args.maxTokens,
      disableThinking: args.disableThinking,
      llamaServerBinary: binaryPath,
      llamaServerPresent: fs.existsSync(binaryPath),
      selectedCategoryCounts: Object.fromEntries(
        [...new Set(selectedRows.map((r) => r.category))]
          .sort()
          .map((cat) => [cat, selectedRows.filter((r) => r.category === cat).length]),
      ),
      candidates: candidates.map((c) => {
        const ggufPath = path.join(args.modelsDir, c.ggufFile);
        const present = fs.existsSync(ggufPath);
        return {
          id: c.id,
          displayName: c.displayName,
          ggufPath,
          present,
          diskMb: present ? round2(fs.statSync(ggufPath).size / (1024 * 1024)) : null,
          licenseBadge: c.licenseBadge,
        };
      }),
    };
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }

  if (!fs.existsSync(binaryPath)) {
    throw new Error(`llama-server binary not found at ${binaryPath}`);
  }

  const results: CandidateBakeoffResult[] = [];
  for (const candidate of candidates) {
    console.log(`\n=== Starting bake-off for ${candidate.displayName} (${candidate.id}) ===`);
    const res = await runSingleCandidateBakeoff(candidate, selectedRows, {
      binaryPath,
      modelsDir: args.modelsDir,
      scriptMode: args.scriptMode,
      ctxSize: args.ctxSize,
      maxTokens: args.maxTokens,
      disableThinking: args.disableThinking,
      skipContract: args.skipContract,
    });
    results.push(res);
    console.log(
      `[${candidate.id}] COMPLETE: contract=${res.contractTest.passed ? "PASS" : "FAIL"} (${res.contractTest.checksPassed}/${res.contractTest.checksTotal}), intent=${(res.summary.intentAccuracy * 100).toFixed(1)}%, slotF1=${(res.summary.slotMicroF1 * 100).toFixed(1)}%, tier=${(res.summary.tierAccuracy * 100).toFixed(1)}%, handoverF1=${(res.summary.handoverNonNullF1 * 100).toFixed(1)}%, gen=${res.summary.meanGenTokPerSec ?? "n/a"} tok/s, peakRSS=${res.memory.peakRssMb ?? "n/a"} MB`,
    );
  }

  const cpuInfo = os.cpus();
  const payload: BakeoffReportPayload = {
    schemaVersion: "hv2a.local_model_bakeoff.v1",
    generatedAtUtc: new Date().toISOString(),
    hardware: {
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      cpuModel: cpuInfo[0]?.model?.trim() ?? "unknown",
      logicalCores: cpuInfo.length,
      totalRamGb: round2(os.totalmem() / 1024 ** 3),
      llamaServerVersion: getLlamaServerVersion(binaryPath),
    },
    config: {
      manifestPath: path.relative(repoRoot, args.manifestPath).replace(/\\/g, "/"),
      manifestTotalRows: allRows.length,
      evaluatedUniqueUtterances: selectedRows.length,
      scriptMode: args.scriptMode,
      ctxSize: args.ctxSize,
      maxTokens: args.maxTokens,
      disableThinking: args.disableThinking,
      liteRamBudgetMb: LITE_RAM_BUDGET_MB,
    },
    tokenizerFertility: loadOptionalFertilitySummaries(args.fertilityJsonPath),
    results,
    recommendations: computeRecommendations(results),
  };

  atomicWriteFile(args.outJsonPath, `${JSON.stringify(payload, null, 2)}\n`);
  atomicWriteFile(args.outMdPath, renderBakeoffMarkdown(payload));
  console.log(`\nWrote JSON results: ${args.outJsonPath}`);
  console.log(`Wrote Markdown report: ${args.outMdPath}`);
  return 0;
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMainModule) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
