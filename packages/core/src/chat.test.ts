import { describe, expect, it } from "vitest";
import type { AgentRunResult } from "@anvikta-labs/karta-shared";
import {
  cleanPlanThought,
  describePageUrl,
  formatAgentResultForUser,
  formatFriendlyError,
  resolveChatTarget,
} from "./chat.js";

function makeResult(overrides: Partial<AgentRunResult> = {}): AgentRunResult {
  return {
    taskId: "11111111-1111-1111-1111-111111111111",
    status: "completed",
    mode: "open_ended",
    stepsTaken: 4,
    localSteps: 1,
    cloudSteps: 4,
    interventions: 0,
    unapprovedHighTierAttempts: 0,
    replyHinglish: "Delhi se Jaipur ke liye 22 trains mil gayi hain.",
    extractedData: {},
    finalUrl: "https://www.irctc.co.in/nget/booking/train-list",
    durationMs: 12400,
    usage: {
      localCalls: 1,
      cloudCalls: 4,
      inputTokens: 4000,
      outputTokens: 600,
      totalTokens: 4600,
      estimatedInr: 0.25,
    },
    ...overrides,
  };
}

describe("chat interactive agent helpers", () => {
  describe("resolveChatTarget", () => {
    it("routes natural Hinglish/English train queries directly to live IRCTC", () => {
      const t1 = resolveChatTarget("Delhi se Jaipur trains search karo");
      expect(t1.startUrl).toBe("https://www.irctc.co.in/nget/train-search");
      expect(t1.reusingCurrentPage).toBe(false);

      const t2 = resolveChatTarget("20 December ko NDLS se JP 3A ki trains dekho");
      expect(t2.startUrl).toBe("https://www.irctc.co.in/nget/train-search");

      const t3 = resolveChatTarget("IRCTC train chart vacancy dekho");
      expect(t3.startUrl).toBe("https://www.irctc.co.in/online-charts/");
    });

    it("keeps the currently open IRCTC results page for conversational follow-ups", () => {
      const current = "https://www.irctc.co.in/nget/booking/train-list";
      const followUp = resolveChatTarget("Fastest train ka schedule dikhao", current);
      expect(followUp.startUrl).toBe(current);
      expect(followUp.reusingCurrentPage).toBe(true);

      const fareCheck = resolveChatTarget("3A ka fare refresh karo", current);
      expect(fareCheck.startUrl).toBe(current);
      expect(fareCheck.reusingCurrentPage).toBe(true);
    });

    it("switches sites cleanly when a new URL, domain, or named site is requested", () => {
      const current = "https://www.irctc.co.in/nget/booking/train-list";
      const wiki = resolveChatTarget("Wikipedia par ISRO ke baare mein batao", current);
      expect(wiki.startUrl).toBe("https://en.wikipedia.org");
      expect(wiki.reusingCurrentPage).toBe(false);

      const explicit = resolveChatTarget("Open https://example.com/pricing and summarize", current);
      expect(explicit.startUrl).toBe("https://example.com/pricing");
      expect(explicit.reusingCurrentPage).toBe(false);

      const bare = resolveChatTarget("Check laptops on amazon.in", current);
      expect(bare.startUrl).toBe("https://amazon.in");
      expect(bare.reusingCurrentPage).toBe(false);
    });

    it("falls back to web search on fresh general queries and reuses active page otherwise", () => {
      const fresh = resolveChatTarget("Today's weather in Jaipur");
      expect(fresh.startUrl).toBe("https://duckduckgo.com");
      expect(fresh.reusingCurrentPage).toBe(false);

      const followUp = resolveChatTarget("Click the first result", "https://duckduckgo.com/?q=jaipur");
      expect(followUp.startUrl).toBe("https://duckduckgo.com/?q=jaipur");
      expect(followUp.reusingCurrentPage).toBe(true);
    });
  });

  describe("formatAgentResultForUser", () => {
    it("renders clean human-readable results without raw JSON or audit clutter", () => {
      const out = formatAgentResultForUser(
        makeResult({
          replyHinglish: "Delhi se Jaipur ke liye 3 fast trains:",
          extractedData: {
            trains: [
              { number: "12015", name: "Ajmer Shatabdi", departure: "06:10" },
              { number: "20978", name: "Vande Bharat Exp", departure: "18:40" },
            ],
          },
        }),
      );
      expect(out.kind).toBe("success");
      expect(out.text).toContain("Delhi se Jaipur ke liye 3 fast trains:");
      expect(out.text).toContain("• number: 12015 · name: Ajmer Shatabdi · departure: 06:10");
      expect(out.text).not.toContain("taskId");
      expect(out.text).not.toContain("unapprovedHighTierAttempts");
      expect(out.text).not.toContain("{");
      expect(out.debugNote).toBeUndefined();
    });

    it("does not duplicate extractedData when replyHinglish already covers the same info (case-insensitively)", () => {
      const out = formatAgentResultForUser(
        makeResult({
          replyHinglish:
            "14 Dec ke liye seats:\n- Mahananda Exp (15484): Train Cancelled\n- North East Exp (12506): Not Available",
          extractedData: {
            "Mahananda Exp (15484) SL": "TRAIN CANCELLED",
            "North East Exp (12506) SL": "NOT AVAILABLE",
          },
        }),
      );
      expect(out.kind).toBe("success");
      expect(out.text).not.toContain("TRAIN CANCELLED");
      expect(out.text).not.toContain("NOT AVAILABLE");
      expect(out.text.match(/Mahananda/gi)?.length).toBe(1);
    });

    it("suppresses near-duplicate train lists with alternate train names and cleans labels when new data exists", () => {
      const dupOut = formatAgentResultForUser(
        makeResult({
          replyHinglish:
            "New Delhi se Patna route par 15 trains available hain, jaise ki Mahananda Exp (15484), North East Exp (12506), Seemanchal Exp (12488), Shramjivi Exp (12392), Vikramshila Exp (12368), Rajdhani Express trains (12424, 12306, 12310), Sampooran Kranti (12394), aur Magadh Express (20802).",
          extractedData: {
            date: "25 Dec 2026",
            sample_trains:
              "Mahananda Exp (15484), Seemanchal Exp (12488), Shramjivi Exp (12392), Vikramshila Exp (12368), RJPB Tejas Raj (12310), Sampooran K Exp (12394), Magadh Express (20802)",
          },
        }),
      );
      expect(dupOut.kind).toBe("success");
      expect(dupOut.text).toContain("Date: 25 Dec 2026");
      expect(dupOut.text).not.toContain("sample trains");
      expect(dupOut.text).not.toContain("RJPB Tejas Raj");

      // Genuinely new trains/fares are preserved, with clean humanized labels (no "sample " prefix)
      const newInfoOut = formatAgentResultForUser(
        makeResult({
          replyHinglish: "Mahananda Exp (15484) check kar li hai.",
          extractedData: {
            total_trains: "15",
            sample_trains: "Mahananda Exp (15484), Seemanchal Exp (12488)",
            fare_details: "Mahananda Exp (15484) SL: WL71, ₹455",
          },
        }),
      );
      expect(newInfoOut.text).toContain("Total trains: 15");
      expect(newInfoOut.text).toContain("Trains: Mahananda Exp (15484), Seemanchal Exp (12488)");
      expect(newInfoOut.text).not.toContain("sample trains");
      expect(newInfoOut.text).toContain("Fare details: Mahananda Exp (15484) SL: WL71, ₹455");
    });

    it("converts safety blocks and failures into calm user-friendly messages", () => {
      const blocked = formatAgentResultForUser(
        makeResult({
          status: "blocked",
          error: "Action classified as T2 exceeds TaskEnvelope maxTier T1.",
        }),
      );
      expect(blocked.kind).toBe("error");
      expect(blocked.text).toContain("Stopped for your safety");
      expect(blocked.text).not.toContain("TaskEnvelope");
      expect(blocked.text).not.toContain("maxTier");

      const failed = formatAgentResultForUser(
        makeResult({
          status: "failed",
          error: "Exceeded maxSteps (15) without completion.",
        }),
      );
      expect(failed.kind).toBe("error");
      expect(failed.text).toContain("Something went wrong");
      expect(failed.text).not.toContain("maxSteps");
    });

    it("renders handover notices clearly without raw JSON", () => {
      const handover = formatAgentResultForUser(
        makeResult({
          status: "handover",
          replyHinglish: "Is page par login zaroori hai — PC par aap khud sign in karein.",
        }),
      );
      expect(handover.kind).toBe("handover");
      expect(handover.text).toContain("Complete it in Edge");
    });
  });

  describe("formatFriendlyError & step helpers", () => {
    it("turns low-level errors into clean one-line messages", () => {
      expect(formatFriendlyError(new Error("net::ERR_NAME_NOT_RESOLVED"))).toContain("couldn't connect");
      expect(formatFriendlyError(new Error("429 Too Many Requests: quota exceeded"))).toContain("rate limit");
      expect(formatFriendlyError(new Error("Target page, context or browser has been closed"))).toContain(
        "browser window was closed",
      );
      expect(formatFriendlyError(new Error("Request timed out after 10000ms"))).toContain("took too long");
      expect(formatFriendlyError(new Error("Unexpected token } in JSON"))).toContain("Something went wrong");
    });

    it("cleans plan thoughts and formats friendly page labels", () => {
      expect(cleanPlanThought("action: Click Search Trains")).toEqual({
        decision: "action",
        thought: "Click Search Trains",
      });
      expect(describePageUrl("https://www.irctc.co.in/nget/train-search")).toBe("IRCTC train search");
      expect(describePageUrl("https://www.irctc.co.in/nget/booking/train-list")).toBe("IRCTC train results");
      expect(describePageUrl("https://en.wikipedia.org/wiki/ISRO")).toBe("en.wikipedia.org");
    });
  });
});
