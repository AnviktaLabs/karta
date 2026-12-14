import type {
  VoiceApprovalContext,
  VoiceApprovalDecision,
  VoiceApprovalPhraseClass,
} from "@anvikta-labs/karta-shared";
import {
  normalizeHinglishText,
  transliterateDevanagariToRoman,
} from "./normalizer.js";

// ============================================================================
// Normalization Helper for Short Spoken Control Phrases
// ============================================================================

function toCleanRomanControlText(input: string): string {
  const basic = normalizeHinglishText(input);
  const roman = transliterateDevanagariToRoman(basic);
  return roman
    .toLowerCase()
    .replace(/['’]/g, "'")
    .replace(/[.,!?;:।॥"()[\]{}]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ============================================================================
// Kill-Switch Phrase Detection (§5.4, §5.5)
// ============================================================================

const EXACT_KILL_SWITCH_PHRASES = new Set([
  "ruko",
  "ruk",
  "ruk jao",
  "ruk jaao",
  "ruk ja",
  "ruko abhi",
  "abhi ruko",
  "abhi ruk jao",
  "abhi ruk jaao",
  "abhi ruk ja",
  "turant ruko",
  "rok do",
  "roko",
  "abhi rok do",
  "turant rok do",
  "stop",
  "stop karo",
  "stop kar do",
  "stop kar de",
  "stop abhi",
  "abhi stop",
  "stop kar do abhi",
  "please stop",
  "stop right now",
  "stop immediately",
  "band karo",
  "band kar",
  "band kar do",
  "abhi band karo",
  "turant band karo",
  "cancel",
  "cancel karo",
  "cancel kar do",
  "cancel kar de",
  "abort",
  "halt",
  "karta stop",
  "karta ruko",
  "karta ruk jao",
  "karta band karo",
  "karta cancel",
  "hey karta stop",
  "ek minute ruko",
  "1 minute ruko",
  "bas ruko",
  "bas band karo",
  "nahi ruko",
  "nahin ruko",
  "no stop",
]);

/**
 * Matches utterances that begin with an explicit stop / cancel / halt imperative
 * (optionally preceded by a short address/urgency modifier like "karta", "abhi",
 * "ek minute", "please", "nahi").
 */
const LEADING_KILL_SWITCH_RE =
  /^(?:(?:hey\s+)?karta\s+|please\s+|abhi\s+|turant\s+|ek\s+minute\s+|1\s+minute\s+|bas\s+|nahi\s+|nahin\s+|no\s+)*(?:ruko|ruk\s+jaa?o|ruk\s+ja|rok\s+do|roko|stop(?:\s+kar(?:\s+do|o))?|band\s+kar(?:\s+do|o)?|cancel(?:\s+kar(?:\s+do|o))?|abort|halt)\b/;

/**
 * Portal/payment handover clauses like "payment par ruk jao", "OTP par ruk jana",
 * "UPI screen par ruk jao" are task instructions, NOT live kill-switch commands.
 */
const HANDOVER_PAUSE_CLAUSE_RE =
  /\b(?:payment|upi|otp|captcha|login|screen|page|aane)\s+(?:par|pe)\s+ruk(?:o|\s+jaa?o|\s+jaana|\s+jana|na)?\b/;

/**
 * Non-stop task verbs indicating a multi-step task command rather than a stop command.
 */
const TASK_COMMAND_VERB_RE =
  /\b(?:kholo|khol|search|dekho|dikhao|book|bharo|bhar|download|rename|dhundo|dhund|draft|nikalo|compare|check|calculate|fetch|pull|sync)\b/;

/**
 * Short trailing kill switch inside an approval reply (e.g. "haan par ruko", "yes stop").
 */
const SHORT_STOP_TOKEN_RE =
  /\b(?:ruko|ruk\s+jaa?o|rok\s+do|roko|stop|band\s+kar(?:\s+do|o)?|cancel|abort|halt)\b/;

/**
 * Returns true if the spoken or typed Hinglish/Hindi/English utterance is a
 * kill-switch command (§5.5). Works across Latin, Devanagari, and mixed script,
 * and avoids false positives on embedded handover clauses like "payment par ruk jao".
 */
export function isKillSwitchPhrase(input: string): boolean {
  const cleaned = toCleanRomanControlText(input);
  if (!cleaned) return false;

  if (EXACT_KILL_SWITCH_PHRASES.has(cleaned)) {
    return true;
  }

  // Never treat embedded handover instructions inside a full task command as kill-switch
  if (HANDOVER_PAUSE_CLAUSE_RE.test(cleaned)) {
    return false;
  }

  if (LEADING_KILL_SWITCH_RE.test(cleaned) && !TASK_COMMAND_VERB_RE.test(cleaned)) {
    return true;
  }

  // Short utterances (<= 5 words) containing an explicit stop token (e.g. "haan par ruko")
  const words = cleaned.split(" ").filter(Boolean);
  if (
    words.length <= 5 &&
    SHORT_STOP_TOKEN_RE.test(cleaned) &&
    !TASK_COMMAND_VERB_RE.test(cleaned)
  ) {
    return true;
  }

  return false;
}

// ============================================================================
// Voice Approval Phrase Classification (§5.4)
// ============================================================================

const APPROVE_PHRASES = new Set([
  "haan",
  "haa",
  "ha",
  "han",
  "haanji",
  "haan ji",
  "ha ji",
  "hanji",
  "han ji",
  "ji",
  "ji haan",
  "ji ha",
  "ji han",
  "yes",
  "yeah",
  "yep",
  "yup",
  "yes please",
  "ok",
  "okay",
  "okey",
  "theek",
  "thik",
  "theek hai",
  "thik hai",
  "ok hai",
  "sahi hai",
  "bilkul",
  "karo",
  "kar do",
  "kar de",
  "aage badho",
  "aage barho",
  "bhej do",
  "submit karo",
  "submit kar do",
  "chalo",
  "proceed",
  "approve",
  "approved",
  "confirm",
  "confirmed",
  "go ahead",
  "haan kar do",
  "ha kar do",
  "haan theek hai",
  "haan thik hai",
  "haan bhej do",
  "haan submit kar do",
  "haan proceed",
  "haan aage badho",
  "haanji kar do",
  "ji haan kar do",
  "yes proceed",
  "yes approve",
  "yes confirm",
  "yes do it",
  "yes go ahead",
  "ok kar do",
  "okay kar do",
  "ok proceed",
  "okay proceed",
  "theek hai kar do",
  "thik hai kar do",
  "theek hai bhej do",
  "bilkul kar do",
]);

const DENY_PHRASES = new Set([
  "nahi",
  "nahin",
  "nhi",
  "na",
  "naa",
  "no",
  "nope",
  "no thanks",
  "no thank you",
  "mat",
  "mat karo",
  "mat kar",
  "mat karna",
  "mat bhejo",
  "mat bhej",
  "mat submit karo",
  "mat delete karo",
  "mat bharo",
  "nahi mat karo",
  "nahin mat karo",
  "nahi karna",
  "nahin karna",
  "nahi chahiye",
  "nahin chahiye",
  "nahi bhejna",
  "nahi bhejo",
  "no don't",
  "no dont",
  "don't",
  "dont",
  "do not",
  "don't do it",
  "dont do it",
  "do not proceed",
  "reject",
  "rejected",
  "deny",
  "denied",
  "rehne do",
  "rahne do",
  "chhodo",
  "chodo",
  "chhod do",
  "galat hai",
  "never",
]);

const HAS_AFFIRM_WORD_RE = /\b(?:haan|haa|han|haanji|yes|yeah|yep|ok|okay|approve|confirm)\b/;
const HAS_NEGATE_WORD_RE = /\b(?:nahi|nahin|nhi|no|nope|mat|reject|deny|don't|dont)\b/;

/**
 * Classifies a voice approval utterance into `"approve" | "deny" | "kill_switch" | "ambiguous"`.
 * Kill-switch phrases always take highest precedence. Contradictory phrases
 * (e.g. "haan nahi") or arbitrary commands return `"ambiguous"`.
 */
export function classifyVoiceApprovalPhrase(
  input: string,
): VoiceApprovalPhraseClass {
  if (isKillSwitchPhrase(input)) {
    return "kill_switch";
  }

  const cleaned = toCleanRomanControlText(input);
  if (!cleaned) return "ambiguous";

  // Contradictory affirmative + negative tokens -> ambiguous (never approve!)
  if (
    HAS_AFFIRM_WORD_RE.test(cleaned) &&
    HAS_NEGATE_WORD_RE.test(cleaned)
  ) {
    return "ambiguous";
  }

  if (DENY_PHRASES.has(cleaned)) {
    return "deny";
  }

  if (APPROVE_PHRASES.has(cleaned)) {
    return "approve";
  }

  // Short negation starting with "nahi"/"no"/"mat" (<= 4 words) without task ambiguity
  const words = cleaned.split(" ").filter(Boolean);
  if (
    words.length <= 4 &&
    /^(?:nahi|nahin|no|mat|don't|dont|do not|reject|deny)\b/.test(cleaned) &&
    !HAS_AFFIRM_WORD_RE.test(cleaned)
  ) {
    return "deny";
  }

  return "ambiguous";
}

// ============================================================================
// §5.4 Voice Approval Security Guard
// ============================================================================

/**
 * Enforces ALL Karta Architecture v6.1 §5.4 voice approval security rules:
 * 1. Kill-switch ALWAYS halts immediately (`outcome: "kill_switch"`, `approved: false`),
 *    even without push-to-talk, even while audio is playing, and even on T3.
 * 2. T3 actions NEVER accept voice alone (`outcome: "rejected_t3_requires_ui_or_telegram"`).
 * 3. Push-to-talk MUST be active (`!pushToTalkActive` -> `outcome: "rejected_no_ptt"`).
 * 4. Voice approval is disabled while Karta's browser or apps are playing audio
 *    (`kartaAudioPlaying` -> `outcome: "rejected_audio_playing"`).
 * 5. Only T2 (or T1/T0) + active push-to-talk + no Karta audio playing + clear
 *    affirmative phrase returns `approved: true, outcome: "approved"`.
 */
export function evaluateVoiceApprovalGuard(
  transcript: string,
  context: VoiceApprovalContext,
): VoiceApprovalDecision {
  const normalizedTranscript = toCleanRomanControlText(transcript);
  const phraseClass = classifyVoiceApprovalPhrase(transcript);

  // Rule 1: Kill switch ALWAYS wins immediately (even without PTT / while audio plays / on T3)
  if (phraseClass === "kill_switch") {
    return {
      approved: false,
      outcome: "kill_switch",
      reason:
        "Kill-switch phrase detected; halting action immediately regardless of tier or PTT state.",
      messageHinglish: "Theek hai, turant ruk gaya. Action cancel kar diya hai.",
      phraseClass,
      normalizedTranscript,
    };
  }

  // Rule 2: T3 NEVER accepts voice alone (§5.4)
  if (context.tier === "T3") {
    return {
      approved: false,
      outcome: "rejected_t3_requires_ui_or_telegram",
      reason: `T3 action ("${context.actionSummary}") cannot be approved by voice alone; UI or Telegram confirmation is required.`,
      messageHinglish:
        "Yeh T3 sensitive action hai — sirf voice se approve nahi hoga. Kripya Karta UI ya Telegram button se confirm karein.",
      phraseClass,
      normalizedTranscript,
    };
  }

  // Rule 3: Push-to-talk is mandatory — always-on listening can NEVER approve (§5.4)
  if (!context.pushToTalkActive) {
    return {
      approved: false,
      outcome: "rejected_no_ptt",
      reason:
        "Push-to-talk is not active; always-on voice listening cannot approve actions.",
      messageHinglish:
        "Always-on voice se approval allowed nahi hai — kripya push-to-talk dabakar confirm karein.",
      phraseClass,
      normalizedTranscript,
    };
  }

  // Rule 4: Playback audio interlock — browser/app audio cannot spoof "haan" (§5.4)
  if (context.kartaAudioPlaying) {
    return {
      approved: false,
      outcome: "rejected_audio_playing",
      reason:
        "Voice approval is turned off while Karta's browser or apps are playing audio.",
      messageHinglish:
        "Browser ya app me audio chal raha hai — suraksha ke liye voice approval band hai. Kripya UI ya Telegram se confirm karein.",
      phraseClass,
      normalizedTranscript,
    };
  }

  // Rule 5: Evaluate spoken phrase under valid PTT + silent playback + non-T3 tier
  if (phraseClass === "approve") {
    return {
      approved: true,
      outcome: "approved",
      reason: `Voice approval accepted via push-to-talk for ${context.tier} action ("${context.actionSummary}").`,
      messageHinglish: "Approval mil gaya — aage badh raha hoon.",
      phraseClass,
      normalizedTranscript,
    };
  }

  if (phraseClass === "deny") {
    return {
      approved: false,
      outcome: "denied",
      reason: `User denied ${context.tier} action ("${context.actionSummary}") by voice.`,
      messageHinglish: "Theek hai, action cancel kar diya gaya hai.",
      phraseClass,
      normalizedTranscript,
    };
  }

  return {
    approved: false,
    outcome: "ambiguous",
    reason: `Voice transcript ("${normalizedTranscript}") was neither a clear approval nor denial.`,
    messageHinglish:
      "Clear confirmation nahi mila — kripya push-to-talk dabakar 'haan' ya 'nahi' bolein, ya UI/Telegram se confirm karein.",
    phraseClass: "ambiguous",
    normalizedTranscript,
  };
}
