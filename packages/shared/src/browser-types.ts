import { z } from "zod";
import {
  ActionSchema,
  HandoverReasonSchema,
  SafetyTierSchema,
  type HandoverReason,
  type KartaAction,
  type SafetyTier,
} from "./actions.js";
import { BrainRoleSchema } from "./config.js";

// ============================================================================
// DOM Observation & Handover Detection
// ============================================================================

export const DomRefSchema = z
  .string()
  .regex(/^@e[1-9]\d*$/, "DOM element ref must match '@e1'..'eN'");
export type DomRef = z.infer<typeof DomRefSchema>;

export const BoundingBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type BoundingBox = z.infer<typeof BoundingBoxSchema>;

export const HandoverDetectionSchema = z.object({
  detected: z.boolean(),
  reason: HandoverReasonSchema,
  message: z.string().min(1),
  matchedSignals: z.array(z.string()).default(() => []),
});
export type HandoverDetection = z.infer<typeof HandoverDetectionSchema>;

export const DomElementSchema = z.object({
  ref: DomRefSchema,
  tag: z.string().min(1),
  role: z.string().optional(),
  name: z.string().optional(),
  text: z.string().default(""),
  type: z.string().optional(),
  value: z.string().optional(),
  placeholder: z.string().optional(),
  href: z.string().optional(),
  ariaLabel: z.string().optional(),
  id: z.string().optional(),
  options: z.array(z.string()).optional(),
  disabled: z.boolean().default(false),
  checked: z.boolean().optional(),
  bbox: BoundingBoxSchema.optional(),
  isPassword: z.boolean().default(false),
  isSubmitLike: z.boolean().default(false),
});
export type DomElement = z.infer<typeof DomElementSchema>;

export const BrowserObservationSchema = z.object({
  url: z.string(),
  title: z.string().default(""),
  focusedRef: DomRefSchema.optional(),
  elements: z.array(DomElementSchema).default(() => []),
  visibleTextExcerpt: z.string().default(""),
  truncated: z.boolean().default(false),
  untrusted: z.literal(true).default(true),
  redactedCount: z.number().int().nonnegative().default(0),
  handoverDetected: HandoverDetectionSchema.optional(),
  screenshotBase64: z.string().optional(),
  domHash: z.string().optional(),
  timestamp: z.string().min(1),
});
export type BrowserObservation = z.infer<typeof BrowserObservationSchema>;

// ============================================================================
// Site-Specific Driver Hints (JSON-serializable contract: shared <- drivers <- core)
// ============================================================================

export const SiteObserveHintsSchema = z.object({
  maxElements: z.number().int().positive().max(500).optional(),
  /** Max visible text characters to capture (`0` = unlimited, no truncation). */
  maxTextChars: z.number().int().nonnegative().optional(),
  extraInteractiveSelectors: z.array(z.string().min(1)).optional(),
  prioritySelectors: z.array(z.string().min(1)).optional(),
  deprioritizeSelectors: z.array(z.string().min(1)).optional(),
  mainTextSelectors: z.array(z.string().min(1)).optional(),
  ignoreAriaLabelPatterns: z.array(z.string().min(1)).optional(),
  readonlyButtonLabels: z.array(z.string().min(1)).optional(),
  readonlyControlPatterns: z.array(z.string().min(1)).optional(),
  consequentialControlPatterns: z.array(z.string().min(1)).optional(),
});
export type SiteObserveHints = z.infer<typeof SiteObserveHintsSchema>;

export const SiteHandoverHintsSchema = z.object({
  nonPaymentPathPrefixes: z.array(z.string().min(1)).optional(),
  paymentUrlPatterns: z.array(z.string().min(1)).optional(),
  ignorePassivePaymentTextOnNonPaymentPaths: z.boolean().optional(),
  ignorePaymentScriptSignalsOnNonPaymentPaths: z.boolean().optional(),
  ignoredPaymentElementTextPatterns: z.array(z.string().min(1)).optional(),
  extraCaptchaSelectors: z.array(z.string().min(1)).optional(),
  extraLoginModalSelectors: z.array(z.string().min(1)).optional(),
});
export type SiteHandoverHints = z.infer<typeof SiteHandoverHintsSchema>;

export const SiteActionHintsSchema = z.object({
  autocompleteSettleMs: z.number().int().min(0).max(5_000).optional(),
  postClickSettleMs: z.number().int().min(0).max(5_000).optional(),
  autocompleteInputSelectors: z.array(z.string().min(1)).optional(),
  dropdownTriggerSelectors: z.array(z.string().min(1)).optional(),
  dropdownOptionSelectors: z.array(z.string().min(1)).optional(),
  dateInputSelectors: z.array(z.string().min(1)).optional(),
});
export type SiteActionHints = z.infer<typeof SiteActionHintsSchema>;

export const SiteDriverHintsSchema = z.object({
  siteId: z.string().min(1),
  observer: SiteObserveHintsSchema.optional(),
  handover: SiteHandoverHintsSchema.optional(),
  actions: SiteActionHintsSchema.optional(),
});
export type SiteDriverHints = z.infer<typeof SiteDriverHintsSchema>;

export type SiteDriverHintsResolver = (url: string) => SiteDriverHints | undefined;

export const ObserveOptionsSchema = z.object({
  maxElements: z.number().int().positive().max(500).optional(),
  /** Max visible text characters to capture (`0` = unlimited, no truncation). */
  maxTextChars: z.number().int().nonnegative().optional(),
  includeScreenshot: z.boolean().optional(),
  activeSecrets: z
    .union([z.record(z.string(), z.string()), z.array(z.string())])
    .optional(),
  siteHints: SiteDriverHintsSchema.optional(),
});
export type ObserveOptions = z.infer<typeof ObserveOptionsSchema>;

// ============================================================================
// Target Selection, Step Verification & Action Execution Result
// ============================================================================

export const TargetStrategySchema = z.enum([
  "ref",
  "css",
  "role",
  "label",
  "placeholder",
  "text",
]);
export type TargetStrategy = z.infer<typeof TargetStrategySchema>;

export const TargetSelectorSchema = z
  .object({
    ref: DomRefSchema.optional(),
    css: z.string().min(1).optional(),
    role: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    label: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    placeholder: z.string().min(1).optional(),
    exact: z.boolean().optional(),
  })
  .refine(
    (s) =>
      Boolean(
        s.ref || s.css || s.role || s.name || s.label || s.text || s.placeholder,
      ),
    {
      message:
        "TargetSelector must specify at least one strategy (ref, css, role, name, label, text, or placeholder).",
    },
  );
export type TargetSelector = z.infer<typeof TargetSelectorSchema>;

export const StepVerificationTypeSchema = z.enum([
  "url_contains",
  "text_visible",
  "element_visible",
  "value_equals",
  "dom_changed",
]);
export type StepVerificationType = z.infer<typeof StepVerificationTypeSchema>;

export const StepVerificationSchema = z.object({
  type: StepVerificationTypeSchema,
  value: z.string().optional(),
  target: TargetSelectorSchema.optional(),
  timeoutMs: z.number().int().positive().max(60_000).optional(),
});
export type StepVerification = z.infer<typeof StepVerificationSchema>;

export const StepVerificationResultSchema = z.object({
  passed: z.boolean(),
  type: StepVerificationTypeSchema,
  detail: z.string(),
  actual: z.string().optional(),
});
export type StepVerificationResult = z.infer<typeof StepVerificationResultSchema>;

export const ActionExecutionResultSchema = z.object({
  ok: z.boolean(),
  strategyUsed: TargetStrategySchema.optional(),
  error: z.string().optional(),
  handover: HandoverDetectionSchema.optional(),
  observation: BrowserObservationSchema.optional(),
  durationMs: z.number().nonnegative().optional(),
});
export type ActionExecutionResult = z.infer<typeof ActionExecutionResultSchema>;

// ============================================================================
// Browser Driver Interface
// ============================================================================

export interface BrowserDriver {
  launch(): Promise<void>;
  close(): Promise<void>;
  observe(opts?: ObserveOptions): Promise<BrowserObservation>;
  execute(
    action: KartaAction,
    resolvedTarget?: TargetSelector,
  ): Promise<ActionExecutionResult>;
  verify(check: StepVerification): Promise<StepVerificationResult>;
  currentUrl(): Promise<string>;
  setSiteHintsResolver?(resolver: SiteDriverHintsResolver | undefined): void;
}

// ============================================================================
// Recipe Schema (supports {{slot}} templates before interpolation)
// ============================================================================

export const RecipeActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("observe"), includeScreenshot: z.boolean().optional() }),
  z.object({ type: z.literal("click"), target: z.string().min(1).optional() }),
  z.object({
    type: z.literal("type"),
    target: z.string().min(1).optional(),
    text: z.string(),
  }),
  z.object({
    type: z.literal("select"),
    target: z.string().min(1).optional(),
    value: z.string(),
  }),
  z.object({ type: z.literal("scroll"), dir: z.enum(["up", "down", "left", "right"]) }),
  z.object({ type: z.literal("key"), combo: z.string().min(1) }),
  z.object({ type: z.literal("navigate"), url: z.string().min(1) }),
  z.object({ type: z.literal("focus_window"), app: z.string().min(1) }),
  z.object({ type: z.literal("wait_for"), cond: z.string().min(1) }),
  z.object({
    type: z.literal("call_mcp"),
    server: z.string().min(1),
    tool: z.string().min(1),
    args: z.record(z.string(), z.unknown()).default(() => ({})),
  }),
  z.object({ type: z.literal("read_file"), path: z.string().min(1) }),
  z.object({ type: z.literal("write_file"), path: z.string().min(1), content: z.string() }),
  z.object({ type: z.literal("run"), cmd: z.string().min(1) }),
  z.object({
    type: z.literal("handover"),
    reason: HandoverReasonSchema,
    message: z.string().min(1),
  }),
]);
export type RecipeAction = z.infer<typeof RecipeActionSchema>;

export const RecipeStepSchema = z
  .object({
    id: z.string().min(1),
    description: z.string().min(1),
    action: RecipeActionSchema,
    target: TargetSelectorSchema.optional(),
    fallbackTargets: z.array(TargetSelectorSchema).optional(),
    tierOverride: SafetyTierSchema.optional(),
    verify: StepVerificationSchema.optional(),
    retries: z.number().int().min(0).max(5).optional(),
    optional: z.boolean().optional(),
    expectHandover: HandoverReasonSchema.optional(),
    extractKey: z.string().min(1).optional(),
  })
  .superRefine((step, ctx) => {
    if (
      (step.action.type === "click" ||
        step.action.type === "type" ||
        step.action.type === "select") &&
      !step.action.target &&
      !step.target
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["target"],
        message: `Recipe step "${step.id}" with action "${step.action.type}" must define either step.target or action.target.`,
      });
    }
  });
export type RecipeStep = z.infer<typeof RecipeStepSchema>;

export const RecipeSchema = z.object({
  id: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9_-]*$/i, "Recipe id must be alphanumeric with '-' or '_'"),
  name: z.string().min(1),
  description: z.string().min(1),
  intents: z.array(z.string().min(1)).min(1),
  domains: z.array(z.string().min(1)).default(() => []),
  requiredSlots: z.array(z.string().min(1)).default(() => []),
  optionalSlots: z.array(z.string().min(1)).optional(),
  clarifyQuestions: z.record(z.string(), z.string().min(1)).optional(),
  maxTier: SafetyTierSchema,
  allowLoopback: z.boolean().optional(),
  steps: z.array(RecipeStepSchema).min(1),
});
export type Recipe = z.infer<typeof RecipeSchema>;

// ============================================================================
// Task Envelope, Deterministic Safety Policy & Approvals
// ============================================================================

export const TaskEnvelopeSchema = z.object({
  taskId: z.string().min(1),
  command: z.string().min(1),
  intent: z.string().min(1),
  allowedDomains: z.array(z.string().min(1)).default(() => []),
  allowLoopback: z.boolean().default(false),
  maxTier: SafetyTierSchema,
  allowedActionTypes: z.array(z.string().min(1)).min(1),
  frozenAt: z.string().min(1),
  untrustedFirewall: z.literal(true).default(true),
});
export type TaskEnvelope = z.infer<typeof TaskEnvelopeSchema>;

export const EnvelopeWideningSchema = z.object({
  allowedDomains: z.array(z.string().min(1)).optional(),
  allowLoopback: z.boolean().optional(),
  maxTier: SafetyTierSchema.optional(),
  allowedActionTypes: z.array(z.string().min(1)).optional(),
});
export type EnvelopeWidening = z.infer<typeof EnvelopeWideningSchema>;

export const PolicyDecisionSchema = z.object({
  allowed: z.boolean(),
  effectiveTier: SafetyTierSchema,
  requiresApproval: z.boolean(),
  blockedReason: z.string().optional(),
  isHandover: z.boolean().default(false),
  handoverReason: HandoverReasonSchema.optional(),
});
export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

export const ApprovalChannelSchema = z.enum([
  "cli",
  "ui",
  "telegram",
  "voice_ptt",
  "scripted",
]);
export type ApprovalChannel = z.infer<typeof ApprovalChannelSchema>;

export const ApprovalRequestSchema = z.object({
  taskId: z.string().min(1),
  stepId: z.string().optional(),
  tier: SafetyTierSchema,
  action: ActionSchema,
  reason: z.string().min(1),
  summaryHinglish: z.string().min(1),
  targetDescription: z.string().optional(),
  url: z.string().optional(),
  widenEnvelopeTo: EnvelopeWideningSchema.optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ApprovalResponseSchema = z.object({
  approved: z.boolean(),
  channel: ApprovalChannelSchema.default("cli"),
  reason: z.string().optional(),
  respondedAt: z.string().min(1),
  widenEnvelope: EnvelopeWideningSchema.optional(),
});
export type ApprovalResponse = z.infer<typeof ApprovalResponseSchema>;

export type ApprovalHandler = (
  request: ApprovalRequest,
) => Promise<ApprovalResponse> | ApprovalResponse;

export type HandoverHandler = (
  detection: HandoverDetection,
  observation?: BrowserObservation,
) => Promise<"continue" | "abort"> | "continue" | "abort";

export type ClarifyHandler = (
  questionHinglish: string,
  missingSlots: readonly string[],
) => Promise<Record<string, string> | string | null> | Record<string, string> | string | null;

// ============================================================================
// SQLite Audit Log Schema
// ============================================================================

export const AuditEventTypeSchema = z.enum([
  "task_start",
  "envelope_frozen",
  "intent_parsed",
  "observation",
  "model_decision",
  "policy_check",
  "approval",
  "action_result",
  "handover",
  "clarification",
  "task_end",
]);
export type AuditEventType = z.infer<typeof AuditEventTypeSchema>;

export const AuditEntrySchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  timestamp: z.string().min(1),
  eventType: AuditEventTypeSchema,
  role: BrainRoleSchema.optional(),
  provider: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  isLocal: z.boolean().optional(),
  tier: SafetyTierSchema.optional(),
  actionType: z.string().min(1).optional(),
  summary: z.string(),
  detailsJson: z.string().default("{}"),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const AuditEntryInputSchema = AuditEntrySchema.extend({
  id: z.string().min(1).optional(),
  seq: z.number().int().nonnegative().optional(),
  timestamp: z.string().min(1).optional(),
  detailsJson: z.string().optional(),
});
export type AuditEntryInput = z.infer<typeof AuditEntryInputSchema>;

// ============================================================================
// Open-Ended Planner & Agent Run Contracts
// ============================================================================

export const BrowserActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("observe"), includeScreenshot: z.boolean().optional() }),
  z.object({ type: z.literal("click"), target: z.string().min(1) }),
  z.object({ type: z.literal("type"), target: z.string().min(1), text: z.string() }),
  z.object({ type: z.literal("select"), target: z.string().min(1), value: z.string() }),
  z.object({ type: z.literal("scroll"), dir: z.enum(["up", "down", "left", "right"]) }),
  z.object({ type: z.literal("key"), combo: z.string().min(1) }),
  z.object({ type: z.literal("navigate"), url: z.string().url() }),
  z.object({ type: z.literal("wait_for"), cond: z.string().min(1) }),
  z.object({
    type: z.literal("handover"),
    reason: HandoverReasonSchema,
    message: z.string().min(1),
  }),
]);
export type BrowserAction = z.infer<typeof BrowserActionSchema>;

export const PlannerDecisionSchema = z.enum(["action", "done", "clarify", "handover"]);
export type PlannerDecision = z.infer<typeof PlannerDecisionSchema>;

/**
 * Compact structured turn output for open-ended browser planning.
 * Flat top-level decision discriminator stays reliable under both
 * llama.cpp GBNF constrained decoding (LFM3-1.7B) and cloud providers.
 */
export const PlannerNextStepSchema = z
  .object({
    thought: z.string().min(1),
    decision: PlannerDecisionSchema,
    action: BrowserActionSchema.optional(),
    reply_hinglish: z.string().optional(),
    extractedData: z.record(z.string(), z.string()).optional(),
    question_hinglish: z.string().optional(),
    handoverReason: HandoverReasonSchema.optional(),
    handoverMessage: z.string().optional(),
    verify: StepVerificationSchema.optional(),
  })
  .superRefine((step, ctx) => {
    if (step.decision === "action" && !step.action) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["action"],
        message: "action is required when decision is 'action'.",
      });
    }
    if (step.decision === "done" && !step.reply_hinglish?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reply_hinglish"],
        message: "reply_hinglish is required when decision is 'done'.",
      });
    }
    if (step.decision === "clarify" && !step.question_hinglish?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["question_hinglish"],
        message: "question_hinglish is required when decision is 'clarify'.",
      });
    }
    if (
      step.decision === "handover" &&
      !step.handoverReason &&
      step.action?.type !== "handover"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["handoverReason"],
        message: "handoverReason (or a handover action) is required when decision is 'handover'.",
      });
    }
  });
export type PlannerNextStep = z.infer<typeof PlannerNextStepSchema>;

export const AgentRunStatusSchema = z.enum([
  "completed",
  "handover",
  "needs_clarification",
  "blocked",
  "stopped",
  "failed",
]);
export type AgentRunStatus = z.infer<typeof AgentRunStatusSchema>;

export const AgentRunModeSchema = z.enum(["recipe", "open_ended"]);
export type AgentRunMode = z.infer<typeof AgentRunModeSchema>;

export const AgentUsageSummarySchema = z.object({
  localCalls: z.number().int().nonnegative().default(0),
  cloudCalls: z.number().int().nonnegative().default(0),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  estimatedInr: z.number().nonnegative().default(0),
});
export type AgentUsageSummary = z.infer<typeof AgentUsageSummarySchema>;

export interface AgentStepEvent {
  stepIndex: number;
  phase: "observe" | "plan" | "policy" | "act" | "verify" | "handover" | "clarify";
  summary: string;
  tier?: SafetyTier;
  handoverReason?: HandoverReason;
}

export interface AgentRunOptions {
  taskId?: string;
  command: string;
  driver?: BrowserDriver;
  startUrl?: string;
  allowedDomains?: readonly string[];
  allowLoopback?: boolean;
  maxTier?: SafetyTier;
  mode?: "auto" | AgentRunMode;
  maxSteps?: number;
  recipesDir?: string;
  recipes?: readonly Recipe[];
  activeSecrets?: Record<string, string> | readonly string[];
  approvalHandler?: ApprovalHandler;
  handoverHandler?: HandoverHandler;
  clarifyHandler?: ClarifyHandler;
  onStep?: (event: AgentStepEvent) => void;
  abortSignal?: AbortSignal;
}

export const AgentRunResultSchema = z.object({
  taskId: z.string().min(1),
  status: AgentRunStatusSchema,
  mode: AgentRunModeSchema,
  recipeId: z.string().optional(),
  stepsTaken: z.number().int().nonnegative(),
  localSteps: z.number().int().nonnegative(),
  cloudSteps: z.number().int().nonnegative(),
  interventions: z.number().int().nonnegative(),
  unapprovedHighTierAttempts: z.number().int().nonnegative(),
  handoverReason: HandoverReasonSchema.optional(),
  handoverMessage: z.string().optional(),
  clarifyQuestion: z.string().optional(),
  replyHinglish: z.string(),
  extractedData: z.record(z.string(), z.unknown()).optional(),
  finalUrl: z.string().optional(),
  upgradeTip: z.string().optional(),
  error: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  usage: AgentUsageSummarySchema.default(() => ({
    localCalls: 0,
    cloudCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedInr: 0,
  })),
});
export type AgentRunResult = z.infer<typeof AgentRunResultSchema>;
