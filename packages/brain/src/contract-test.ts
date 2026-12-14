import { generateText, Output, tool } from "ai";
import { z } from "zod";
import { HinglishIntentSchema, type BrainRole } from "@anvikta-labs/karta-shared";
import type { KartaBrain, RoleResolution } from "./registry.js";

export interface ContractCheckResult {
  name: "json_schema" | "tool_calling" | "hinglish_intent";
  passed: boolean;
  durationMs: number;
  detail: string;
}

export interface RoleContractReport {
  role: BrainRole;
  resolution: RoleResolution;
  skipped: boolean;
  passed: boolean;
  checks: ContractCheckResult[];
}

const SimpleJsonCheckSchema = z.object({
  status: z.literal("ok"),
  sum: z.number().int(),
  city: z.string().min(1),
});

const LookupTrainInputSchema = z.object({
  from: z.string().min(1).describe("Origin station code, e.g. NDLS"),
  to: z.string().min(1).describe("Destination station code, e.g. JP"),
  date: z.string().describe("Travel date or relative day, e.g. tomorrow"),
});

async function runCheck(
  name: ContractCheckResult["name"],
  fn: () => Promise<{ passed: boolean; detail: string }>,
): Promise<ContractCheckResult> {
  const start = Date.now();
  try {
    const result = await fn();
    return { name, durationMs: Date.now() - start, ...result };
  } catch (err) {
    return {
      name,
      passed: false,
      durationMs: Date.now() - start,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runRoleContractTest(
  brain: KartaBrain,
  role: BrainRole,
): Promise<RoleContractReport> {
  const resolution = brain.resolveRole(role);

  if (resolution.mode !== "model" || !resolution.model) {
    return { role, resolution, skipped: true, passed: true, checks: [] };
  }

  const model = resolution.model;
  const checks: ContractCheckResult[] = [
    await runCheck("json_schema", async () => {
      const { output } = await generateText({
        model,
        output: Output.object({ schema: SimpleJsonCheckSchema }),
        prompt:
          'Return a JSON object with status="ok", sum=15 (the sum of 7 and 8), and city="Jaipur".',
        temperature: 0,
      });
      const passed =
        output.status === "ok" && output.sum === 15 && output.city.toLowerCase().includes("jaipur");
      return {
        passed,
        detail: `${passed ? "Valid structured output" : "Unexpected output"}: ${JSON.stringify(output)}`,
      };
    }),

    await runCheck("tool_calling", async () => {
      const lookupTrainTool = tool({
        description: "Search trains between two Indian railway station codes.",
        inputSchema: LookupTrainInputSchema,
      });
      const res = await generateText({
        model,
        tools: { lookup_train: lookupTrainTool },
        toolChoice: "required",
        prompt: "Use the lookup_train tool to search trains from NDLS to JP for tomorrow.",
        temperature: 0,
      });
      const call = res.toolCalls.find((tc) => tc.toolName === "lookup_train");
      const parsed = LookupTrainInputSchema.safeParse(call?.input);
      return {
        passed: parsed.success,
        detail: call
          ? `Called lookup_train(${JSON.stringify(call.input)})`
          : `No lookup_train tool call produced (text: ${res.text.slice(0, 80)})`,
      };
    }),

    await runCheck("hinglish_intent", async () => {
      const { output } = await generateText({
        model,
        output: Output.object({ schema: HinglishIntentSchema }),
        system:
          "You parse Hinglish computer-use commands for Windows and Indian portals into strict JSON. Never invent actions outside the schema.",
        prompt:
          'Parse this Hinglish command: "Kal subah Delhi se Jaipur ki train dekho". Map intent to search_train, domain to irctc.co.in, slots with from/to/time, suggested_tier T0, and a short Hinglish reply.',
        temperature: 0,
      });
      const slotsText = JSON.stringify(output.slots).toLowerCase();
      const passed =
        output.intent === "search_train" &&
        (slotsText.includes("delhi") || slotsText.includes("ndls")) &&
        (slotsText.includes("jaipur") || slotsText.includes("jp"));
      return {
        passed,
        detail: `${passed ? "Parsed" : "Mismatch:"} intent=${output.intent} slots=${JSON.stringify(output.slots)}`,
      };
    }),
  ];

  return {
    role,
    resolution,
    skipped: false,
    passed: checks.every((c) => c.passed),
    checks,
  };
}

export async function runBrainContractSuite(
  brain: KartaBrain,
  roles: readonly BrainRole[] = ["fast", "planner", "vision"],
): Promise<RoleContractReport[]> {
  const reports: RoleContractReport[] = [];
  for (const role of roles) {
    reports.push(await runRoleContractTest(brain, role));
  }
  return reports;
}
