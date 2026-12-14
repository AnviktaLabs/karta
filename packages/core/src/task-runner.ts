import { generateText, Output } from "ai";
import {
  HinglishIntentSchema,
  type BrainRole,
  type HinglishIntent,
} from "@anvikta-labs/karta-shared";
import type { KartaBrain } from "@anvikta-labs/karta-brain";
import {
  isKillSwitchPhrase,
  normalizeHinglishText,
  resolveIndianStationCode,
} from "@anvikta-labs/karta-voice-nlu";

export interface IntentTaskResult {
  command: string;
  normalizedCommand: string;
  role: BrainRole;
  requestedSpec: string;
  effectiveSpec: string;
  provider: string;
  modelId: string;
  isLocal: boolean;
  fallbackUsed: boolean;
  fallbackReason?: string;
  intent: HinglishIntent;
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
  upgradeTip?: string;
}

const HINGLISH_PLANNER_SYSTEM_PROMPT = [
  "You are Karta, a Windows computer-use agent for Hindi/Hinglish and English users.",
  "Parse the user's command into a strict JSON intent with slots and safety tier.",
  "Safety tiers: T0=read-only, T1=reversible form fill/open app, T2=send/submit/delete/install, T3=financial/identity/OTP/CAPTCHA.",
  "Never fabricate credentials or bypass CAPTCHA/OTP.",
].join(" ");

/**
 * Executes a single Hinglish command through the configured brain role.
 * Switching `brain.planner` from `local:lfm3-1.7b` to `google:gemini-3.8-flash`
 * runs the exact same task on Gemini with zero code changes.
 */
export async function runIntentTask(
  command: string,
  brain: KartaBrain,
  options: { role?: "fast" | "planner" } = {},
): Promise<IntentTaskResult> {
  const normalizedCommand = normalizeHinglishText(command);
  const role: "fast" | "planner" = options.role ?? "planner";

  if (isKillSwitchPhrase(normalizedCommand)) {
    return {
      command,
      normalizedCommand,
      role,
      requestedSpec: brain.config.brain[role],
      effectiveSpec: "local:kill-switch",
      provider: "local",
      modelId: "kill-switch",
      isLocal: true,
      fallbackUsed: false,
      intent: {
        intent: "stop",
        slots: {},
        requires_approval: false,
        suggested_tier: "T0",
        reply_hinglish: "Theek hai, ruk gaya.",
      },
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const resolution = brain.resolveRole(role);
  if (resolution.mode !== "model" || !resolution.model) {
    throw new Error(`Role "${role}" could not be resolved to an executable model.`);
  }

  brain.usage.assertWithinBudget(resolution.isLocal);

  const response = await generateText({
    model: resolution.model,
    output: Output.object({ schema: HinglishIntentSchema }),
    system: HINGLISH_PLANNER_SYSTEM_PROMPT,
    prompt: normalizedCommand,
    temperature: 0,
  });

  const intent: HinglishIntent = {
    ...response.output,
    slots: { ...response.output.slots },
  };

  if (intent.intent === "search_train") {
    for (const key of ["from", "to"] as const) {
      const place = intent.slots[key];
      const code = place ? resolveIndianStationCode(place) : undefined;
      if (code) intent.slots[`${key}_code`] = code;
    }
  }

  const inputTokens = response.usage?.inputTokens ?? 0;
  const outputTokens = response.usage?.outputTokens ?? 0;

  brain.usage.record({
    role,
    provider: resolution.provider,
    modelId: resolution.modelId,
    inputTokens,
    outputTokens,
    estimatedInr: resolution.isLocal ? 0 : ((inputTokens + outputTokens) / 1_000_000) * 35,
  });

  return {
    command,
    normalizedCommand,
    role,
    requestedSpec: resolution.requestedSpec,
    effectiveSpec: resolution.effectiveSpec,
    provider: resolution.provider,
    modelId: resolution.modelId,
    isLocal: resolution.isLocal,
    fallbackUsed: resolution.fallbackUsed,
    fallbackReason: resolution.fallbackReason,
    intent,
    usage: { inputTokens, outputTokens },
    upgradeTip: brain.getUpgradeTip(),
  };
}
