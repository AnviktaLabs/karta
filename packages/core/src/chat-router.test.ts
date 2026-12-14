import { describe, expect, it } from "vitest";
import { createDefaultConfig } from "@anvikta-labs/karta-shared";
import { createKartaBrain, MemoryKeyStore } from "@anvikta-labs/karta-brain";
import {
  answerDirectly,
  classifyChatIntentFastPath,
  parseChatRouteDecisionResilient,
  routeChatTurn,
  tryEvaluateSafeMath,
} from "./chat-router.js";

function makeMockBrain(handlers: {
  onLocal?: (body: string) => string;
  onCloud?: (body: string) => string;
}) {
  const config = createDefaultConfig();
  config.brain.fast = "local:lfm3-1.7b-q8";
  config.brain.planner = "google:gemini-3.8-flash";
  const keyStore = new MemoryKeyStore();
  keyStore.set("google", "test-mock-google-key");

  let localCalls = 0;
  let cloudCalls = 0;
  const capturedLocalBodies: string[] = [];
  const capturedCloudBodies: string[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const rawBody = typeof init?.body === "string" ? init.body : "{}";

    if (url.includes("127.0.0.1:19999")) {
      localCalls += 1;
      capturedLocalBodies.push(rawBody);
      const content = handlers.onLocal?.(rawBody) ?? '{"route":"direct","reason":"ok"}';
      return new Response(
        JSON.stringify({
          id: `chatcmpl-${localCalls}`,
          object: "chat.completion",
          created: 1733970000,
          model: "lfm3-1.7b-q8",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 90, completion_tokens: 25, total_tokens: 115 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    cloudCalls += 1;
    capturedCloudBodies.push(rawBody);
    const text = handlers.onCloud?.(rawBody) ?? "Direct cloud answer.";
    return new Response(
      JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 40, totalTokenCount: 160 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const brain = createKartaBrain({
    config,
    env: {},
    keyStore,
    localEndpoints: {
      "lfm3-1.7b-q8": { baseURL: "http://127.0.0.1:19999/v1", apiKey: "local-test" },
    },
    fetchImpl,
    usageFilePath: null,
  });

  return {
    brain,
    getLocalCalls: () => localCalls,
    getCloudCalls: () => cloudCalls,
    capturedLocalBodies,
    capturedCloudBodies,
  };
}

describe("chat-router: lightweight intent router", () => {
  describe("tryEvaluateSafeMath", () => {
    it("evaluates simple and compound arithmetic expressions accurately", () => {
      expect(tryEvaluateSafeMath("1+1")).toEqual({ expression: "1+1", result: "2" });
      expect(tryEvaluateSafeMath("what is 1 + 1?")).toEqual({ expression: "1 + 1", result: "2" });
      expect(tryEvaluateSafeMath("1+1 kitna hota hai?")).toEqual({ expression: "1+1", result: "2" });
      expect(tryEvaluateSafeMath("(455 * 4) + 120")).toEqual({ expression: "(455 * 4) + 120", result: "1940" });
      expect(tryEvaluateSafeMath("15% of 2400")).toEqual({ expression: "15% of 2400", result: "360" });
      expect(tryEvaluateSafeMath("2^10")).toEqual({ expression: "2^10", result: "1024" });
      expect(tryEvaluateSafeMath("0.1 + 0.2")).toEqual({ expression: "0.1 + 0.2", result: "0.3" });
      expect(tryEvaluateSafeMath("1,250 + 750")).toEqual({ expression: "1,250 + 750", result: "2000" });
    });

    it("rejects dates, bare numbers, division by zero, huge exponents, and web search requests", () => {
      expect(tryEvaluateSafeMath("25/12/2026")).toBeUndefined();
      expect(tryEvaluateSafeMath("2026-12-25")).toBeUndefined();
      expect(tryEvaluateSafeMath("14-12-2026")).toBeUndefined();
      expect(tryEvaluateSafeMath("12310")).toBeUndefined();
      expect(tryEvaluateSafeMath("-42")).toBeUndefined();
      expect(tryEvaluateSafeMath("10 / 0")).toBeUndefined();
      expect(tryEvaluateSafeMath("9^99999")).toBeUndefined();
      expect(tryEvaluateSafeMath("search 1+1 on duckduckgo")).toBeUndefined();
    });
  });

  describe("classifyChatIntentFastPath", () => {
    it("routes pure math and greetings directly without touching the browser", () => {
      expect(classifyChatIntentFastPath("1+1")).toMatchObject({
        route: "direct",
        source: "math",
        directReply: "1+1 = 2",
      });
      // Even while IRCTC is open, a quick math calculation stays browser-free!
      expect(
        classifyChatIntentFastPath("455 * 4", "https://www.irctc.co.in/nget/booking/train-list"),
      ).toMatchObject({
        route: "direct",
        source: "math",
        directReply: "455 * 4 = 1820",
      });
      expect(classifyChatIntentFastPath("hi")).toMatchObject({
        route: "direct",
        preferredDirectRole: "fast",
      });
      expect(classifyChatIntentFastPath("namaste!")).toMatchObject({
        route: "direct",
        preferredDirectRole: "fast",
      });
    });

    it("routes explicit URLs, sites, IRCTC queries, live lookups, and open-page actions to browser", () => {
      expect(classifyChatIntentFastPath("Open https://example.com/pricing")?.route).toBe("browser");
      expect(classifyChatIntentFastPath("Check laptops on amazon.in")?.route).toBe("browser");
      expect(classifyChatIntentFastPath("Wikipedia par ISRO ke baare mein batao")?.route).toBe("browser");
      expect(classifyChatIntentFastPath("25 Dec ko New Delhi se Patna trains dekho")?.route).toBe("browser");
      expect(classifyChatIntentFastPath("Today's weather in Jaipur")?.route).toBe("browser");
      expect(classifyChatIntentFastPath("aaj ka gold rate")?.route).toBe("browser");
      expect(
        classifyChatIntentFastPath("Click the first result", "https://duckduckgo.com/?q=jaipur")?.route,
      ).toBe("browser");
      expect(
        classifyChatIntentFastPath("3A ka fare refresh karo", "https://www.irctc.co.in/nget/booking/train-list")
          ?.route,
      ).toBe("browser");
    });

    it("defers general Q&A and definitional questions to the local LLM router", () => {
      expect(classifyChatIntentFastPath("capital of France")).toBeUndefined();
      expect(classifyChatIntentFastPath("write a TypeScript debounce function")).toBeUndefined();
      expect(classifyChatIntentFastPath("what is GitHub?")).toBeUndefined();
      expect(classifyChatIntentFastPath("what is tatkal?")).toBeUndefined();
      expect(classifyChatIntentFastPath("PNR full form")).toBeUndefined();
    });
  });

  describe("routeChatTurn & answerDirectly", () => {
    it("resolves 1+1 in 0ms with zero LLM calls and zero browser", async () => {
      const mock = makeMockBrain({});
      const res = await routeChatTurn({ command: "1+1", brain: mock.brain });
      expect(res.route).toBe("direct");
      expect(res.source).toBe("math");
      expect(res.directReply).toBe("1+1 = 2");
      expect(mock.getLocalCalls()).toBe(0);
      expect(mock.getCloudCalls()).toBe(0);
    });

    it("uses the local fast model to route static facts directly with an inline reply", async () => {
      const mock = makeMockBrain({
        onLocal: () =>
          JSON.stringify({
            route: "direct",
            reason: "static_fact",
            needs_stronger_model: false,
            direct_reply: "The capital of France is Paris.",
          }),
      });

      const res = await routeChatTurn({ command: "capital of France", brain: mock.brain });
      expect(res.route).toBe("direct");
      expect(res.source).toBe("local_router");
      expect(res.directReply).toBe("The capital of France is Paris.");
      expect(mock.getLocalCalls()).toBe(1);
      expect(mock.getCloudCalls()).toBe(0);
    });

    it("escalates complex direct requests (coding) to planner role WITHOUT launching browser", async () => {
      const mock = makeMockBrain({
        onLocal: () =>
          JSON.stringify({
            route: "direct",
            reason: "coding",
            needs_stronger_model: true,
          }),
        onCloud: () => "Here is a snippet:\n```ts\nexport const add = (a: number, b: number) => a + b;\n```",
      });

      const routed = await routeChatTurn({
        command: "write a TypeScript add helper",
        brain: mock.brain,
      });
      expect(routed.route).toBe("direct");
      expect(routed.directReply).toBeUndefined();
      expect(routed.directRole).toBe("planner");

      const direct = await answerDirectly({
        command: "write a TypeScript add helper",
        brain: mock.brain,
        role: routed.directRole,
      });
      expect(direct.role).toBe("planner");
      // Must preserve markdown code fences in coding replies!
      expect(direct.reply).toContain("```ts");
      expect(direct.reply).toContain("Here is a snippet:");
      expect(mock.getCloudCalls()).toBe(1);
    });

    it("passes active browser URL to the local router so open-page follow-ups route to browser", async () => {
      const mock = makeMockBrain({
        onLocal: () =>
          JSON.stringify({
            route: "browser",
            reason: "open_page_followup",
            needs_stronger_model: false,
          }),
      });

      const res = await routeChatTurn({
        command: "which one is fastest?",
        brain: mock.brain,
        currentUrl: "https://www.irctc.co.in/nget/booking/train-list",
      });
      expect(res.route).toBe("browser");
      expect(res.source).toBe("local_router");
      expect(mock.capturedLocalBodies[0]).toContain("https://www.irctc.co.in/nget/booking/train-list");
    });

    it("parses local 1.7B router outputs wrapped in <think> tags and markdown fences", () => {
      const parsed = parseChatRouteDecisionResilient(
        '<think>Simple math/fact</think>\n```json\n{"route":"direct","reason":"fact","needs_stronger_model":false,"reply":"Tokyo"}\n```',
      );
      expect(parsed).toEqual({
        route: "direct",
        reason: "fact",
        needs_stronger_model: false,
        direct_reply: "Tokyo",
      });
    });
  });
});
