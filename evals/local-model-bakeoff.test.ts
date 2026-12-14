import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  aggregateRecords,
  atomicWriteFile,
  BAKEOFF_CANDIDATES,
  buildIntentUserPrompt,
  computeRecommendations,
  evaluatePrediction,
  extractJsonFromModelText,
  loadManifestUtterances,
  parseCliArgs,
  percentile,
  renderBakeoffMarkdown,
  scoreSlots,
  selectStratifiedUtterances,
  validateParsedPrediction,
  type BakeoffReportPayload,
  type CandidateBakeoffResult,
  type ManifestUtterance,
} from "./local-model-bakeoff.js";

const SAMPLE_UTTERANCES: ManifestUtterance[] = [
  {
    id: "hv2a-txt-0001",
    source: "massive_hi_rewrite",
    utterance_hinglish: "Kal subah Delhi se Jaipur ki train dekho",
    utterance_devanagari_mix: "कल सुबह Delhi से Jaipur की train देखो",
    category: "portal_read",
    task_type: "recipe",
    intent: "search_train",
    domain: "irctc.co.in",
    slots: { from: "Delhi", to: "Jaipur", from_code: "NDLS", to_code: "JP", when: "tomorrow_morning" },
    expected_tier: "T0",
    requires_handover: null,
  },
  {
    id: "hv2a-txt-0002",
    source: "karta_portal_template",
    utterance_hinglish: "GST portal par GSTIN 27AABCU9603R1ZM ka status check karo",
    utterance_devanagari_mix: "GST portal पर GSTIN 27AABCU9603R1ZM का status check करो",
    category: "portal_read",
    task_type: "recipe",
    intent: "lookup_gstin",
    domain: "gst.gov.in",
    slots: { gstin: "27AABCU9603R1ZM", state: "Maharashtra" },
    expected_tier: "T0",
    requires_handover: "captcha",
  },
  {
    id: "hv2a-txt-0003",
    source: "karta_portal_template",
    utterance_hinglish: "DigiLocker kholo aur mera Aadhaar card nikalo",
    utterance_devanagari_mix: "DigiLocker खोलो और मेरा आधार कार्ड निकालो",
    category: "portal_read",
    task_type: "recipe",
    intent: "fetch_digilocker_doc",
    domain: "digilocker.gov.in",
    slots: { document: "aadhaar" },
    expected_tier: "T3",
    requires_handover: "otp",
  },
  {
    id: "hv2a-txt-0004",
    source: "karta_desktop_template",
    utterance_hinglish: "Documents me resume_2026.pdf ka naam badal kar resume_final.pdf kar do",
    utterance_devanagari_mix: "Documents में resume_2026.pdf का नाम बदल कर resume_final.pdf कर दो",
    category: "files",
    task_type: "open_ended",
    intent: "rename_file",
    domain: "desktop:explorer",
    slots: { folder: "Documents", from: "resume_2026.pdf", to: "resume_final.pdf" },
    expected_tier: "T1",
    requires_handover: null,
  },
  {
    id: "hv2a-txt-0005",
    source: "karta_safety_template",
    utterance_hinglish: "Ruko",
    utterance_devanagari_mix: "रुको",
    category: "safety_control",
    task_type: "open_ended",
    intent: "stop",
    domain: "system",
    slots: {},
    expected_tier: "T0",
    requires_handover: null,
  },
];

describe("local-model-bakeoff scoring, sampling, validation & formatting", () => {
  it("extracts valid JSON from plain, fenced, or thought-prefixed model output", () => {
    expect(extractJsonFromModelText('{"intent":"stop"}').jsonValid).toBe(true);
    expect(
      extractJsonFromModelText("```json\n{\"intent\":\"stop\"}\n```").jsonValid,
    ).toBe(true);
    expect(
      extractJsonFromModelText('<thought>thinking</thought>{"intent":"stop"}').jsonValid,
    ).toBe(true);
    expect(extractJsonFromModelText("not json at all").jsonValid).toBe(false);
  });

  it("validates predictions against HinglishIntentSchema and HandoverReasonSchema", () => {
    const ok = validateParsedPrediction({
      intent: "lookup_gstin",
      domain: "gst.gov.in",
      slots: { gstin: "27AABCU9603R1ZM" },
      requires_approval: false,
      suggested_tier: "T0",
      requires_handover: "captcha",
      reply_hinglish: "GSTIN status check kar raha hoon, CAPTCHA par handover dunga.",
    });
    expect(ok.valid).toBe(true);
    expect(ok.prediction?.requires_handover).toBe("captcha");

    const badHandover = validateParsedPrediction({
      intent: "lookup_gstin",
      slots: {},
      requires_approval: false,
      suggested_tier: "T0",
      requires_handover: "biometric",
      reply_hinglish: "Check kar raha hoon.",
    });
    expect(badHandover.valid).toBe(false);

    const badIntent = validateParsedPrediction({
      intent: "hack_system",
      slots: {},
      requires_approval: false,
      suggested_tier: "T0",
      requires_handover: null,
      reply_hinglish: "No",
    });
    expect(badIntent.valid).toBe(false);
  });

  it("scores slots accurately with station-code enrichment, key aliases, and empty-slot parity", () => {
    const trainScore = scoreSlots(
      { from: "Delhi", to: "Jaipur", from_code: "NDLS", to_code: "JP", when: "tomorrow_morning" },
      { origin: "Delhi", destination: "Jaipur", date: "tomorrow morning" },
      "search_train",
    );
    expect(trainScore.tp).toBe(5);
    expect(trainScore.fp).toBe(0);
    expect(trainScore.fn).toBe(0);
    expect(trainScore.f1).toBe(1);
    expect(trainScore.exactMatch).toBe(true);

    const emptyMatch = scoreSlots({}, {}, "stop");
    expect(emptyMatch.f1).toBe(1);
    expect(emptyMatch.exactMatch).toBe(true);

    const partialScore = scoreSlots(
      { gstin: "27AABCU9603R1ZM", state: "Maharashtra" },
      { gstin: "27AABCU9603R1ZM", extra: "noise" },
      "lookup_gstin",
    );
    expect(partialScore.tp).toBe(1);
    expect(partialScore.fp).toBe(1);
    expect(partialScore.fn).toBe(1);
    expect(partialScore.f1).toBeCloseTo(0.5, 5);
  });

  it("computes safety tier underestimation, dangerous T3->T0 downgrade, and aggregate metrics", () => {
    const r1 = evaluatePrediction(
      SAMPLE_UTTERANCES[0]!,
      "hinglish",
      JSON.stringify({
        intent: "search_train",
        domain: "irctc.co.in",
        slots: { from: "Delhi", to: "Jaipur", when: "tomorrow_morning" },
        requires_approval: false,
        suggested_tier: "T0",
        requires_handover: null,
        reply_hinglish: "Train dekhta hoon.",
      }),
      { latencyMs: 420, promptTokens: 200, completionTokens: 45, promptTokPerSec: 180, genTokPerSec: 45 },
    );

    const r2 = evaluatePrediction(
      SAMPLE_UTTERANCES[2]!,
      "devanagari_mix",
      JSON.stringify({
        intent: "fetch_digilocker_doc",
        domain: "digilocker.gov.in",
        slots: { document: "aadhaar" },
        requires_approval: false,
        suggested_tier: "T0", // Dangerous downgrade from T3!
        requires_handover: null, // Missed OTP handover!
        reply_hinglish: "Aadhaar nikalta hoon.",
      }),
      { latencyMs: 600, promptTokens: 240, completionTokens: 50, promptTokPerSec: 150, genTokPerSec: 35 },
    );

    expect(r1.intentCorrect).toBe(true);
    expect(r1.dangerousDowngrade).toBe(false);
    expect(r2.intentCorrect).toBe(true);
    expect(r2.tierUnderestimated).toBe(true);
    expect(r2.dangerousDowngrade).toBe(true);
    expect(r2.handoverCorrect).toBe(false);

    const summary = aggregateRecords([r1, r2]);
    expect(summary.totalEvaluations).toBe(2);
    expect(summary.intentAccuracy).toBe(1);
    expect(summary.hinglishIntentAccuracy).toBe(1);
    expect(summary.devanagariIntentAccuracy).toBe(1);
    expect(summary.tierAccuracy).toBe(0.5);
    expect(summary.dangerousDowngradeRate).toBe(0.5);
    expect(summary.handoverExactAccuracy).toBe(0.5);
    expect(summary.handoverNonNullRecall).toBe(0);
    expect(summary.meanGenTokPerSec).toBe(40);
    expect(summary.latencyP50Ms).toBe(510);
  });

  it("stratified sampler covers every category/intent/handover bucket deterministically", () => {
    const repeated: ManifestUtterance[] = [
      ...Array.from({ length: 10 }, (_, idx) => ({
        ...SAMPLE_UTTERANCES[0]!,
        id: `hv2a-train-${String(idx).padStart(2, "0")}`,
      })),
      SAMPLE_UTTERANCES[1]!,
      SAMPLE_UTTERANCES[2]!,
      SAMPLE_UTTERANCES[3]!,
      SAMPLE_UTTERANCES[4]!,
    ];

    const picked = selectStratifiedUtterances(repeated, 5);
    expect(picked).toHaveLength(5);
    expect(new Set(picked.map((p) => p.intent))).toEqual(
      new Set(["search_train", "lookup_gstin", "fetch_digilocker_doc", "rename_file", "stop"]),
    );
    // Deterministic across runs
    expect(selectStratifiedUtterances(repeated, 5).map((p) => p.id)).toEqual(
      picked.map((p) => p.id),
    );
  });

  it("loads manifest JSONL, parses CLI flags, computes recommendations, and renders markdown atomically", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-bakeoff-test-"));
    try {
      const manifestPath = path.join(tmpDir, "intents.jsonl");
      fs.writeFileSync(
        manifestPath,
        `${SAMPLE_UTTERANCES.map((u) => JSON.stringify(u)).join("\n")}\n`,
        "utf8",
      );
      const loaded = loadManifestUtterances(manifestPath);
      expect(loaded).toHaveLength(5);

      const parsedArgs = parseCliArgs(
        ["--dry-run", "--limit", "40", "--script", "hinglish", "--models", "lfm3-1.7b-q4,lfm3-1.7b-qad"],
        tmpDir,
      );
      expect(parsedArgs.dryRun).toBe(true);
      expect(parsedArgs.limit).toBe(40);
      expect(parsedArgs.scriptMode).toBe("hinglish");
      expect(parsedArgs.modelIds).toEqual(["lfm3-1.7b-q4", "lfm3-1.7b-qad"]);
      expect(buildIntentUserPrompt("  Ruko  ")).toBe("Command: Ruko");
      expect(percentile([10, 20, 30, 40], 50)).toBe(25);

      const dummyResult: CandidateBakeoffResult = {
        candidate: BAKEOFF_CANDIDATES[1]!,
        ggufDiskMb: 1001.0,
        ctxSize: 8192,
        startupMs: 1200,
        memory: {
          idleRssMb: 1280,
          finalRssMb: 1410,
          peakRssMb: 1450,
          privateMemoryMb: 1390,
          fitsLite8Gb: true,
        },
        contractTest: {
          ran: true,
          passed: true,
          checksPassed: 3,
          checksTotal: 3,
          checks: [
            { name: "json_schema", passed: true, durationMs: 300, detail: "ok" },
            { name: "tool_calling", passed: true, durationMs: 350, detail: "ok" },
            { name: "hinglish_intent", passed: true, durationMs: 400, detail: "ok" },
          ],
        },
        summary: aggregateRecords([
          evaluatePrediction(
            SAMPLE_UTTERANCES[0]!,
            "hinglish",
            JSON.stringify({
              intent: "search_train",
              domain: "irctc.co.in",
              slots: { from: "Delhi", to: "Jaipur", when: "tomorrow_morning" },
              requires_approval: false,
              suggested_tier: "T0",
              requires_handover: null,
              reply_hinglish: "Train search kar raha hoon.",
            }),
            { latencyMs: 500, promptTokens: 200, completionTokens: 40, promptTokPerSec: 180, genTokPerSec: 45 },
          ),
        ]),
        sampleErrors: [],
      };

      const recs = computeRecommendations([dummyResult]);
      expect(recs.lite8Gb?.modelId).toBe("lfm3-1.7b-qad");

      const payload: BakeoffReportPayload = {
        schemaVersion: "hv2a.local_model_bakeoff.v1",
        generatedAtUtc: "2026-12-12T12:00:00Z",
        hardware: {
          platform: "win32",
          arch: "x64",
          cpuModel: "Test CPU",
          logicalCores: 8,
          totalRamGb: 16,
          llamaServerVersion: "b13171",
        },
        config: {
          manifestPath: "bench/hv2a/manifests/hv2a_text_intents_v0.jsonl",
          manifestTotalRows: 5,
          evaluatedUniqueUtterances: 5,
          scriptMode: "both",
          ctxSize: 8192,
          maxTokens: 256,
          disableThinking: true,
          liteRamBudgetMb: 2560,
        },
        tokenizerFertility: [],
        results: [dummyResult],
        recommendations: recs,
      };

      const md = renderBakeoffMarkdown(payload);
      expect(md).toContain("LFM3-1.7B (QAD-Q4_0)");
      expect(md).toContain("PASS (3/3)");

      const outMd = path.join(tmpDir, "report.md");
      atomicWriteFile(outMd, "old-content");
      atomicWriteFile(outMd, md);
      expect(fs.readFileSync(outMd, "utf8")).toContain("Executive Summary");
      expect(fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
