import { z } from "zod";

export const SafetyTierSchema = z.enum(["T0", "T1", "T2", "T3"]);
export type SafetyTier = z.infer<typeof SafetyTierSchema>;

export const HandoverReasonSchema = z.enum(["otp", "captcha", "login", "payment"]);
export type HandoverReason = z.infer<typeof HandoverReasonSchema>;

export const ActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("observe"), includeScreenshot: z.boolean().optional() }),
  z.object({ type: z.literal("click"), target: z.string().min(1) }),
  z.object({ type: z.literal("type"), target: z.string().min(1), text: z.string() }),
  z.object({ type: z.literal("select"), target: z.string().min(1), value: z.string() }),
  z.object({ type: z.literal("scroll"), dir: z.enum(["up", "down", "left", "right"]) }),
  z.object({ type: z.literal("key"), combo: z.string().min(1) }),
  z.object({ type: z.literal("navigate"), url: z.string().url() }),
  z.object({ type: z.literal("focus_window"), app: z.string().min(1) }),
  z.object({ type: z.literal("wait_for"), cond: z.string().min(1) }),
  z.object({
    type: z.literal("call_mcp"),
    server: z.string().min(1),
    tool: z.string().min(1),
    args: z.record(z.string(), z.unknown()).default({}),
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

export type KartaAction = z.infer<typeof ActionSchema>;

export const HinglishIntentSchema = z.object({
  intent: z.enum([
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
  ]),
  domain: z.string().optional(),
  slots: z.record(z.string(), z.string()).default({}),
  requires_approval: z.boolean().default(false),
  suggested_tier: SafetyTierSchema.default("T0"),
  reply_hinglish: z.string().min(1),
});

export type HinglishIntent = z.infer<typeof HinglishIntentSchema>;
