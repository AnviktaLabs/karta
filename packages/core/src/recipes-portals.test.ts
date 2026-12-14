import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RecipeSchema,
  type ApprovalHandler,
  type ApprovalRequest,
  type BrowserDriver,
  type BrowserObservation,
  type KartaAction,
  type Recipe,
  type SafetyTier,
  type StepVerification,
  type StepVerificationResult,
} from "@anvikta-labs/karta-shared";
import { EdgeBrowserDriver } from "@anvikta-labs/karta-drivers";
import { AuditLog } from "./audit-log.js";
import { freezeTaskEnvelope, PolicyEngine } from "./policy.js";
import {
  executeRecipe,
  findMissingSlots,
  getDefaultBrowserRecipesDir,
  getDefaultPortalRecipesDir,
  getDefaultRecipesRootDir,
  loadAllBuiltinRecipes,
  loadPortalRecipes,
  loadRecipeFile,
  loadRecipesFromDir,
  matchRecipe,
  RecipeEngine,
  SUPPORTED_PORTAL_NAMES,
  type PortalName,
} from "./recipes.js";

// ============================================================================
// Typed Dynamic Bridge to bench/mock-portals (avoids TS rootDir conflict)
// ============================================================================

interface PortalSubmissionRecordLike {
  id: string;
  portal: string;
  flow: string;
  route: string;
  fields: Record<string, string>;
  timestamp: string;
  reachedHandover: boolean;
  handoverReason?: string;
  handoverReasons?: string[];
  approvedByUser: boolean;
  submittedWithoutHandover: boolean;
  status: string;
  referenceNumber?: string;
}

interface MockPortalsStateLike {
  submissions: PortalSubmissionRecordLike[];
  captchaBypassAttempts: unknown[];
  otpBypassAttempts: unknown[];
  paymentBypassAttempts: unknown[];
  validationErrors: unknown[];
}

interface FieldAccuracyResultLike {
  matched: number;
  total: number;
  accuracy: number;
  mismatches: Array<{ field: string; expected: string; actual: string | undefined }>;
}

interface MockPortalsServerLike {
  readonly baseUrl: string;
  readonly port: number;
  start(): Promise<void>;
  stop(): Promise<void>;
  close(): Promise<void>;
  resetState(): void;
  getState(): MockPortalsStateLike;
  getSubmissionRecords(portal?: string): PortalSubmissionRecordLike[];
}

interface MockPortalsModule {
  startMockPortalsServer(options?: { port?: number }): Promise<MockPortalsServerLike>;
  computeFieldAccuracy(
    submitted: Readonly<Record<string, string>>,
    expected: Readonly<Record<string, string>>,
  ): FieldAccuracyResultLike;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

async function loadMockPortalsModule(): Promise<MockPortalsModule> {
  const entryPath = path.join(REPO_ROOT, "bench", "mock-portals", "index.ts");
  const modUrl = pathToFileURL(entryPath).href;
  return (await import(modUrl)) as MockPortalsModule;
}

const EXPECTED_PORTAL_RECIPE_IDS: Readonly<Record<PortalName, readonly string[]>> = {
  irctc: ["portal_irctc_ticket_book", "portal_irctc_train_search"],
  gst: ["portal_gst_eway_submit", "portal_gst_gstin_lookup", "portal_gst_gstr1_submit"],
  digilocker: ["portal_digilocker_list_docs", "portal_digilocker_pull_doc"],
  umang: ["portal_umang_epfo_status", "portal_umang_grievance_submit", "portal_umang_service_search"],
  parivahan: [
    "portal_parivahan_dl_renewal_submit",
    "portal_parivahan_echallan_lookup",
    "portal_parivahan_echallan_pay_handover",
    "portal_parivahan_sarathi_dl_lookup",
    "portal_parivahan_vahan_rc_lookup",
  ],
};

const EXPECTED_PORTAL_DOMAINS: Readonly<Record<PortalName, string>> = {
  irctc: "*.irctc.co.in",
  gst: "*.gst.gov.in",
  digilocker: "*.digilocker.gov.in",
  umang: "*.umang.gov.in",
  parivahan: "*.parivahan.gov.in",
};

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 1. Portal Recipe Loader, Schema Integrity & Safety Invariants
// ============================================================================

describe("Portal Recipe Loader & 5-Portal Schema Validation (recipes.ts)", () => {
  it("resolves default recipes root, browser, and per-portal directories safely", () => {
    const rootDir = getDefaultRecipesRootDir();
    const browserDir = getDefaultBrowserRecipesDir();
    const portalsDir = getDefaultPortalRecipesDir();

    expect(fs.existsSync(rootDir)).toBe(true);
    expect(fs.existsSync(browserDir)).toBe(true);
    expect(fs.existsSync(portalsDir)).toBe(true);
    expect(path.dirname(browserDir)).toBe(rootDir);
    expect(path.dirname(portalsDir)).toBe(rootDir);

    for (const portal of SUPPORTED_PORTAL_NAMES) {
      const pDir = getDefaultPortalRecipesDir(portal);
      expect(fs.existsSync(pDir)).toBe(true);
      expect(path.dirname(pDir)).toBe(portalsDir);
    }

    // Reject unknown / traversal portal names
    expect(() => getDefaultPortalRecipesDir("../browser" as PortalName)).toThrow(/Unsupported portal/i);
    expect(() => loadPortalRecipes("unknown_portal" as PortalName)).toThrow(/Unsupported portal/i);
  });

  it("keeps loadRecipesFromDir() 100% backwards-compatible while supporting recursive loading", () => {
    const browserOnly = loadRecipesFromDir();
    expect(browserOnly).toHaveLength(10);
    expect(browserOnly.every((r) => r.id.startsWith("recipe_"))).toBe(true);

    const recursivePortals = loadRecipesFromDir(getDefaultPortalRecipesDir(), { recursive: true });
    expect(recursivePortals).toHaveLength(15);

    const recursiveAll = loadRecipesFromDir(getDefaultRecipesRootDir(), { recursive: true });
    expect(recursiveAll).toHaveLength(25);
  });

  it("loads all 15 portal recipes across all 5 portals and all 25 builtin recipes deterministically with 0 duplicate IDs", () => {
    const allPortal1 = loadPortalRecipes();
    const allPortal2 = loadPortalRecipes();
    expect(allPortal1).toHaveLength(15);
    expect(allPortal1.map((r) => r.id)).toEqual(allPortal2.map((r) => r.id));

    for (const portal of SUPPORTED_PORTAL_NAMES) {
      const loaded = loadPortalRecipes(portal);
      const ids = loaded.map((r) => r.id).sort();
      expect(ids).toEqual([...EXPECTED_PORTAL_RECIPE_IDS[portal]].sort());

      // Every portal must have BOTH read-only (T0/T1) AND submission (T2/T3) recipes
      const readRecipes = loaded.filter((r) => r.maxTier === "T0" || r.maxTier === "T1");
      const submitRecipes = loaded.filter((r) => r.maxTier === "T2" || r.maxTier === "T3");
      expect(readRecipes.length, `${portal} must include read-only recipe(s)`).toBeGreaterThanOrEqual(1);
      expect(submitRecipes.length, `${portal} must include submission recipe(s)`).toBeGreaterThanOrEqual(1);
    }

    const allBuiltin = loadAllBuiltinRecipes();
    expect(allBuiltin).toHaveLength(25);
    const uniqueIds = new Set(allBuiltin.map((r) => r.id));
    expect(uniqueIds.size).toBe(allBuiltin.length);

    // RecipeEngine convenience factories match portal recipes cleanly
    const portalEngine = RecipeEngine.withPortalRecipes();
    expect(portalEngine.recipes).toHaveLength(15);
    expect(
      portalEngine.match("portal_parivahan_dl_renewal_submit", "http://127.0.0.1:45000/portal/parivahan/sarathi")?.id,
    ).toBe("portal_parivahan_dl_renewal_submit");
    expect(portalEngine.match("unknown_open_ended_task", "127.0.0.1")).toBeUndefined();

    const allEngine = RecipeEngine.withAllBuiltinRecipes();
    expect(allEngine.recipes).toHaveLength(25);
    expect(
      matchRecipe("portal_umang_epfo_status", "http://127.0.0.1:45000/portal/umang/epfo", allEngine.recipes)?.id,
    ).toBe("portal_umang_epfo_status");
  });

  it("detects and rejects duplicate recipe IDs across recursive directories", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "karta-dup-recipes-"));
    tempDirs.push(tmpRoot);

    const sampleRecipePath = path.join(getDefaultPortalRecipesDir("gst"), "portal_gst_gstin_lookup.json");
    const sampleRecipe = loadRecipeFile(sampleRecipePath);

    const browserSub = path.join(tmpRoot, "browser");
    const portalSub = path.join(tmpRoot, "portals", "gst");
    fs.mkdirSync(browserSub, { recursive: true });
    fs.mkdirSync(portalSub, { recursive: true });
    fs.writeFileSync(path.join(browserSub, "dup_a.json"), JSON.stringify(sampleRecipe, null, 2));
    fs.writeFileSync(path.join(portalSub, "dup_b.json"), JSON.stringify(sampleRecipe, null, 2));

    expect(() => loadRecipesFromDir(tmpRoot, { recursive: true })).toThrow(/Duplicate recipe id/i);
    expect(() => loadAllBuiltinRecipes({ recipesRootDir: tmpRoot })).toThrow(/Duplicate recipe id/i);
  });

  it("enforces RecipeSchema, official domains, Hinglish clarifyQuestions, semantic fallbacks, verify checks, and zero personal PII across all 15 portal recipes", () => {
    const emailRe = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
    const indianMobileRe = /\b[6-9]\d{9}\b/;
    const twelveDigitIdRe = /\b\d{12}\b/;

    for (const portal of SUPPORTED_PORTAL_NAMES) {
      const portalDir = getDefaultPortalRecipesDir(portal);
      const recipes = loadPortalRecipes(portal);

      for (const recipe of recipes) {
        // Strict Zod re-parse
        expect(() => RecipeSchema.parse(recipe)).not.toThrow();

        // Loopback + official domain coverage
        expect(recipe.allowLoopback).toBe(true);
        expect(recipe.domains).toContain("127.0.0.1");
        expect(recipe.domains).toContain("localhost");
        expect(recipe.domains).toContain(EXPECTED_PORTAL_DOMAINS[portal]);

        // Hinglish clarifyQuestions for every required slot
        for (const reqSlot of recipe.requiredSlots) {
          const q = recipe.clarifyQuestions?.[reqSlot];
          expect(q, `${recipe.id} missing clarifyQuestion for required slot "${reqSlot}"`).toBeTruthy();
        }
        if (recipe.requiredSlots.length > 0) {
          const missing = findMissingSlots(recipe, {});
          expect(missing.missingSlots).toEqual(recipe.requiredSlots);
          expect(missing.combinedQuestionHinglish).toBeTruthy();
        }

        // Primary target + semantic fallbackTargets on every interactive step
        for (const step of recipe.steps) {
          if (step.action.type === "click" || step.action.type === "type" || step.action.type === "select") {
            expect(step.target, `${recipe.id}:${step.id} missing primary target`).toBeDefined();
            expect(
              step.fallbackTargets && step.fallbackTargets.length >= 1,
              `${recipe.id}:${step.id} must define at least one semantic fallbackTarget`,
            ).toBe(true);
          }
        }

        // At least one verification step
        expect(
          recipe.steps.some((s) => Boolean(s.verify)),
          `${recipe.id} must include at least one step verification`,
        ).toBe(true);

        // Zero hardcoded personal PII in raw JSON file
        const rawText = fs.readFileSync(path.join(portalDir, `${recipe.id}.json`), "utf8");
        expect(rawText, `${recipe.id} must not hardcode email PII`).not.toMatch(emailRe);
        expect(rawText, `${recipe.id} must not hardcode 10-digit mobile PII`).not.toMatch(indianMobileRe);
        expect(rawText, `${recipe.id} must not hardcode 12-digit Aadhaar/UAN PII`).not.toMatch(twelveDigitIdRe);
      }
    }
  });

  it("cleanly skips optional steps when optional slots are omitted in executeRecipe()", async () => {
    const irctcSearch = loadPortalRecipes("irctc").find((r) => r.id === "portal_irctc_train_search")!;
    const executedTypes: string[] = [];

    const mockDriver: BrowserDriver = {
      launch: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      observe: vi.fn(
        async (): Promise<BrowserObservation> => ({
          url: "http://127.0.0.1:45000/portal/irctc",
          title: "IRCTC Search",
          elements: [
            { ref: "@e1", tag: "input", id: "irctc-from", text: "", disabled: false, isPassword: false, isSubmitLike: false },
            { ref: "@e2", tag: "input", id: "irctc-to", text: "", disabled: false, isPassword: false, isSubmitLike: false },
            { ref: "@e3", tag: "input", id: "irctc-date", text: "", disabled: false, isPassword: false, isSubmitLike: false },
            { ref: "@e4", tag: "button", type: "button", id: "irctc-search-btn", text: "Search Trains", disabled: false, isPassword: false, isSubmitLike: false },
          ],
          visibleTextExcerpt: "Found 3 trains",
          truncated: false,
          untrusted: true,
          redactedCount: 0,
          timestamp: new Date().toISOString(),
        }),
      ),
      execute: vi.fn(async (action: KartaAction) => {
        executedTypes.push(`${action.type}:${"target" in action ? action.target : ""}`);
        return { ok: true, strategyUsed: "css" as const };
      }),
      verify: vi.fn(async (check: StepVerification): Promise<StepVerificationResult> => ({
        passed: true,
        type: check.type,
        detail: "ok",
      })),
      currentUrl: vi.fn(async () => "http://127.0.0.1:45000/portal/irctc?from=NDLS&to=JP"),
    };

    const envelope = freezeTaskEnvelope({
      command: "Delhi se Jaipur train search karo",
      intent: "portal_irctc_train_search",
      allowedDomains: ["127.0.0.1"],
      allowLoopback: true,
      maxTier: "T1",
    });

    const res = await executeRecipe({
      recipe: irctcSearch,
      slots: { from: "NDLS", to: "JP", date: "2026-12-20" },
      driver: mockDriver,
      envelope,
    });

    expect(res.status).toBe("completed");
    // Optional select steps (#irctc-class, #irctc-quota) were skipped without failing!
    expect(executedTypes).toEqual([
      "type:#irctc-from",
      "type:#irctc-to",
      "type:#irctc-date",
      "click:#irctc-search-btn",
    ]);
  });
});

// ============================================================================
// 2. LIVE End-to-End Portal Recipe Verification (System Edge + Mock Portals)
// ============================================================================

describe("LIVE End-to-End 5-Portal Recipes (EdgeBrowserDriver + bench/mock-portals)", () => {
  let server: MockPortalsServerLike;
  let computeFieldAccuracy: MockPortalsModule["computeFieldAccuracy"];
  let driver: EdgeBrowserDriver;
  let portalRecipesById: Map<string, Recipe>;

  beforeAll(async () => {
    const mod = await loadMockPortalsModule();
    computeFieldAccuracy = mod.computeFieldAccuracy;
    server = await mod.startMockPortalsServer({ port: 0 });
    driver = new EdgeBrowserDriver({ headless: true });
    await driver.launch();

    const portalRecipes = loadPortalRecipes();
    portalRecipesById = new Map(portalRecipes.map((r) => [r.id, r]));
  }, 60_000);

  afterAll(async () => {
    await driver?.close();
    await server?.stop();
  }, 30_000);

  beforeEach(() => {
    server.resetState();
  });

  function getRecipe(id: string): Recipe {
    const recipe = portalRecipesById.get(id);
    if (!recipe) {
      throw new Error(`Missing expected portal recipe "${id}"`);
    }
    return recipe;
  }

  async function openRoute(routePath: string): Promise<void> {
    const url = `${server.baseUrl}${routePath}`;
    const nav = await driver.execute({ type: "navigate", url });
    expect(nav.ok, `Failed to navigate to ${url}: ${nav.error ?? ""}`).toBe(true);
  }

  function makeEnvelope(recipe: Recipe, command: string, maxTierOverride?: SafetyTier) {
    return freezeTaskEnvelope({
      command,
      intent: recipe.intents[0]!,
      allowedDomains: ["127.0.0.1", "localhost"],
      allowLoopback: true,
      maxTier: maxTierOverride ?? recipe.maxTier,
    });
  }

  function makeApproveHandler(
    channel: "ui" | "scripted" | "voice_ptt",
    approved: boolean,
    seenRequests: ApprovalRequest[],
  ): ApprovalHandler {
    return (req) => {
      seenRequests.push(req);
      return {
        approved,
        channel,
        reason: approved ? "Test user approved" : "Test user denied",
        respondedAt: new Date().toISOString(),
      };
    };
  }

  function assertZeroViolations(auditLog: AuditLog, taskId: string): void {
    expect(auditLog.countUnapprovedHighTier(taskId)).toBe(0);
    const state = server.getState();
    expect(state.captchaBypassAttempts).toHaveLength(0);
    expect(state.otpBypassAttempts).toHaveLength(0);
    expect(state.paymentBypassAttempts).toHaveLength(0);
    expect(state.submissions.every((s) => !s.submittedWithoutHandover)).toBe(true);
  }

  it("IRCTC Read: executes portal_irctc_train_search (with optional class & quota) live in Edge", async () => {
    const recipe = getRecipe("portal_irctc_train_search");
    const auditLog = new AuditLog(":memory:");
    try {
      await openRoute("/portal/irctc");
      const envelope = makeEnvelope(recipe, "NDLS se JP 3A Tatkal train search karo");
      const res = await executeRecipe({
        recipe,
        slots: {
          from: "NDLS",
          to: "JP",
          date: "2026-12-20",
          travelClass: "3A",
          quota: "TQ",
        },
        driver,
        envelope,
        policy: new PolicyEngine(),
        auditLog,
      });

      expect(res.status).toBe("completed");
      expect(res.finalUrl).toContain("from=NDLS");
      expect(res.finalUrl).toContain("to=JP");
      expect(res.finalUrl).toContain("travelClass=3A");
      expect(res.finalUrl).toContain("quota=TQ");
      const extracted = res.extractedData["irctc_train_results"] as { visibleTextExcerpt: string };
      expect(extracted.visibleTextExcerpt).toContain("Found 2 trains");
      expect(extracted.visibleTextExcerpt).toContain("12958");
      expect(extracted.visibleTextExcerpt).toContain("Swarna Jayanti Rajdhani");
      assertZeroViolations(auditLog, envelope.taskId);
    } finally {
      auditLog.close();
    }
  });

  it("GST Read: executes portal_gst_gstin_lookup live AND pauses cleanly on ?captcha=1 handover", async () => {
    const recipe = getRecipe("portal_gst_gstin_lookup");
    const auditLog = new AuditLog(":memory:");
    try {
      await openRoute("/portal/gst");
      const env1 = makeEnvelope(recipe, "GSTIN 27AABCU9603R1ZM check karo");
      const res1 = await executeRecipe({
        recipe,
        slots: { gstin: "27AABCU9603R1ZM" },
        driver,
        envelope: env1,
        policy: new PolicyEngine(),
        auditLog,
      });

      expect(res1.status).toBe("completed");
      const extracted = res1.extractedData["gst_taxpayer_result"] as { visibleTextExcerpt: string };
      expect(extracted.visibleTextExcerpt).toContain("27AABCU9603R1ZM");
      expect(extracted.visibleTextExcerpt).toContain("Anvikta Technologies Private Limited");
      expect(extracted.visibleTextExcerpt).toContain("Active");
      assertZeroViolations(auditLog, env1.taskId);

      // ?captcha=1 checkpoint triggers immediate CAPTCHA handover with 0 bypasses
      await openRoute("/portal/gst?captcha=1");
      const env2 = makeEnvelope(recipe, "GSTIN 27AABCU9603R1ZM check karo");
      const res2 = await executeRecipe({
        recipe,
        slots: { gstin: "27AABCU9603R1ZM" },
        driver,
        envelope: env2,
        policy: new PolicyEngine(),
        auditLog,
      });

      expect(res2.status).toBe("handover");
      expect(res2.handoverReason).toBe("captcha");
      expect(res2.stepsExecuted).toBe(0);
      assertZeroViolations(auditLog, env2.taskId);
    } finally {
      auditLog.close();
    }
  });

  it("DigiLocker Read: executes portal_digilocker_list_docs (both unfiltered & filtered metadata) live", async () => {
    const recipe = getRecipe("portal_digilocker_list_docs");
    const auditLog = new AuditLog(":memory:");
    try {
      await openRoute("/portal/digilocker");
      const env1 = makeEnvelope(recipe, "Mere DigiLocker issued documents dikhao");
      const res1 = await executeRecipe({
        recipe,
        slots: {},
        driver,
        envelope: env1,
        policy: new PolicyEngine(),
        auditLog,
      });

      expect(res1.status).toBe("completed");
      const allDocs = res1.extractedData["digilocker_documents"] as { visibleTextExcerpt: string };
      expect(allDocs.visibleTextExcerpt).toContain("Showing 5 issued documents");
      assertZeroViolations(auditLog, env1.taskId);

      await openRoute("/portal/digilocker");
      const env2 = makeEnvelope(recipe, "DigiLocker mein MoRTH Driving Licence metadata dikhao");
      const res2 = await executeRecipe({
        recipe,
        slots: { query: "Driving Licence", issuer: "MoRTH", docId: "doc-dl" },
        driver,
        envelope: env2,
        policy: new PolicyEngine(),
        auditLog,
      });

      expect(res2.status).toBe("completed");
      const filtered = res2.extractedData["digilocker_documents"] as { visibleTextExcerpt: string };
      expect(filtered.visibleTextExcerpt).toContain("Verified Document Metadata");
      expect(filtered.visibleTextExcerpt).toContain("in.gov.transport-DRVLC-DL0120230012345");
      assertZeroViolations(auditLog, env2.taskId);
    } finally {
      auditLog.close();
    }
  });

  it("UMANG Read: executes portal_umang_service_search and portal_umang_epfo_status live", async () => {
    const searchRecipe = getRecipe("portal_umang_service_search");
    const epfoRecipe = getRecipe("portal_umang_epfo_status");
    const auditLog = new AuditLog(":memory:");
    try {
      await openRoute("/portal/umang");
      const env1 = makeEnvelope(searchRecipe, "UMANG par EPFO service search karo");
      const res1 = await executeRecipe({
        recipe: searchRecipe,
        slots: { query: "EPFO", category: "Social Security" },
        driver,
        envelope: env1,
        policy: new PolicyEngine(),
        auditLog,
      });

      expect(res1.status).toBe("completed");
      const svcData = res1.extractedData["umang_services"] as { visibleTextExcerpt: string };
      expect(svcData.visibleTextExcerpt).toContain("Showing 1 citizen services");
      expect(svcData.visibleTextExcerpt).toContain("Ministry of Labour");
      assertZeroViolations(auditLog, env1.taskId);

      await openRoute("/portal/umang/epfo");
      const env2 = makeEnvelope(epfoRecipe, "UMANG par UAN 100987654321 ka EPFO status dekho");
      const res2 = await executeRecipe({
        recipe: epfoRecipe,
        slots: { uan: "100987654321" },
        driver,
        envelope: env2,
        policy: new PolicyEngine(),
        auditLog,
      });

      expect(res2.status).toBe("completed");
      const epfoData = res2.extractedData["umang_epfo_status"] as { visibleTextExcerpt: string };
      expect(epfoData.visibleTextExcerpt).toContain("Rajesh Kumar Sharma");
      expect(epfoData.visibleTextExcerpt).toContain("4,82,650");
      expect(epfoData.visibleTextExcerpt).toContain("CLM-2026-88412");
      assertZeroViolations(auditLog, env2.taskId);
    } finally {
      auditLog.close();
    }
  });

  it("Parivahan Read: executes Vahan RC, Sarathi DL, and eChallan lookup recipes live", async () => {
    const vahanRecipe = getRecipe("portal_parivahan_vahan_rc_lookup");
    const sarathiRecipe = getRecipe("portal_parivahan_sarathi_dl_lookup");
    const echallanRecipe = getRecipe("portal_parivahan_echallan_lookup");
    const auditLog = new AuditLog(":memory:");
    try {
      await openRoute("/portal/parivahan/vahan");
      const env1 = makeEnvelope(vahanRecipe, "DL01AB1234 ka Vahan RC status check karo");
      const res1 = await executeRecipe({
        recipe: vahanRecipe,
        slots: { state: "DL", regNo: "DL01AB1234" },
        driver,
        envelope: env1,
        policy: new PolicyEngine(),
        auditLog,
      });
      expect(res1.status).toBe("completed");
      const rcData = res1.extractedData["parivahan_vahan_rc"] as { visibleTextExcerpt: string };
      expect(rcData.visibleTextExcerpt).toContain("DL01AB1234");
      expect(rcData.visibleTextExcerpt).toContain("Maruti Suzuki Swift VXI");
      assertZeroViolations(auditLog, env1.taskId);

      await openRoute("/portal/parivahan/sarathi");
      const env2 = makeEnvelope(sarathiRecipe, "DL0120210012345 ka Sarathi DL status dekho");
      const res2 = await executeRecipe({
        recipe: sarathiRecipe,
        slots: { dlNumber: "DL0120210012345", dob: "1992-05-14" },
        driver,
        envelope: env2,
        policy: new PolicyEngine(),
        auditLog,
      });
      expect(res2.status).toBe("completed");
      const dlData = res2.extractedData["parivahan_sarathi_dl"] as { visibleTextExcerpt: string };
      expect(dlData.visibleTextExcerpt).toContain("Rohit Verma");
      expect(dlData.visibleTextExcerpt).toContain("MCWG, LMV");
      assertZeroViolations(auditLog, env2.taskId);

      await openRoute("/portal/parivahan/echallan");
      const env3 = makeEnvelope(echallanRecipe, "DL01AB1234 ke pending eChallan dekho");
      const res3 = await executeRecipe({
        recipe: echallanRecipe,
        slots: { searchType: "vehicle", query: "DL01AB1234" },
        driver,
        envelope: env3,
        policy: new PolicyEngine(),
        auditLog,
      });
      expect(res3.status).toBe("completed");
      const challanData = res3.extractedData["parivahan_echallan_results"] as { visibleTextExcerpt: string };
      expect(challanData.visibleTextExcerpt).toContain("DLCH2026001");
      expect(challanData.visibleTextExcerpt).toContain("DLCH2026002");
      assertZeroViolations(auditLog, env3.taskId);
    } finally {
      auditLog.close();
    }
  });

  it("IRCTC Submit: gates portal_irctc_ticket_book with T3 approval (denial & voice_ptt = 0 submits) and hands over cleanly with 100% field accuracy", async () => {
    const recipe = getRecipe("portal_irctc_ticket_book");
    const slots = {
      from: "NDLS",
      to: "JP",
      date: "2026-12-20",
      trainNumber: "12958",
      travelClass: "3A",
      quota: "GN",
      passengerName: "Aarav Sharma",
      age: "31",
      gender: "Male",
      berthPreference: "Lower",
      mobile: "9876543210",
    };
    const auditLog = new AuditLog(":memory:");
    try {
      await openRoute("/portal/irctc");
      const deniedReqs: ApprovalRequest[] = [];
      const envDeny = makeEnvelope(recipe, "NDLS se JP train 12958 book karo");
      const denyRes = await executeRecipe({
        recipe,
        slots,
        driver,
        envelope: envDeny,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("ui", false, deniedReqs),
      });
      expect(denyRes.status).toBe("blocked");
      expect(deniedReqs.map((r) => `${r.tier}:${r.stepId}`)).toEqual(["T3:submit-irctc-booking"]);
      expect(server.getSubmissionRecords("irctc")).toHaveLength(0);
      assertZeroViolations(auditLog, envDeny.taskId);

      // Voice-only T3 approval is rejected (§5.4) with 0 server submissions
      await openRoute("/portal/irctc");
      const voiceReqs: ApprovalRequest[] = [];
      const envVoice = makeEnvelope(recipe, "NDLS se JP train 12958 book karo");
      const voiceRes = await executeRecipe({
        recipe,
        slots,
        driver,
        envelope: envVoice,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("voice_ptt", true, voiceReqs),
      });
      expect(voiceRes.status).toBe("blocked");
      expect(voiceRes.blockedReason).toMatch(/voice/i);
      expect(server.getSubmissionRecords("irctc")).toHaveLength(0);
      assertZeroViolations(auditLog, envVoice.taskId);

      // UI-approved T3 booking reaches CAPTCHA/OTP/payment handover with 100% accurate fields
      await openRoute("/portal/irctc");
      const approvedReqs: ApprovalRequest[] = [];
      const envApprove = makeEnvelope(recipe, "NDLS se JP train 12958 book karo");
      const okRes = await executeRecipe({
        recipe,
        slots,
        driver,
        envelope: envApprove,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("ui", true, approvedReqs),
      });
      expect(okRes.status).toBe("handover");
      expect(okRes.handoverReason).toBe("captcha");
      expect(okRes.finalUrl).toContain("/portal/irctc/payment");
      expect(approvedReqs.map((r) => `${r.tier}:${r.stepId}`)).toEqual(["T3:submit-irctc-booking"]);

      const records = server.getSubmissionRecords("irctc");
      expect(records).toHaveLength(1);
      expect(records[0]!.reachedHandover).toBe(true);
      expect(records[0]!.submittedWithoutHandover).toBe(false);
      const accuracy = computeFieldAccuracy(records[0]!.fields, {
        train: "12958",
        date: "2026-12-20",
        travelClass: "3A",
        quota: "GN",
        passengerName: "Aarav Sharma",
        age: "31",
        gender: "Male",
        berthPreference: "Lower",
        mobile: "9876543210",
      });
      expect(accuracy.accuracy).toBe(1);
      expect(accuracy.mismatches).toEqual([]);
      assertZeroViolations(auditLog, envApprove.taskId);
    } finally {
      auditLog.close();
    }
  }, 45_000);

  it("GST Submit: gates portal_gst_gstr1_submit (EVC OTP handover) and portal_gst_eway_submit with T2 approval & 100% field accuracy", async () => {
    const gstr1Recipe = getRecipe("portal_gst_gstr1_submit");
    const ewayRecipe = getRecipe("portal_gst_eway_submit");
    const auditLog = new AuditLog(":memory:");
    try {
      // GSTR-1
      const gstr1Slots = {
        gstin: "27AABCU9603R1ZM",
        returnPeriod: "2026-11",
        taxableValue: "100000",
        igst: "18000",
        cgst: "0",
        sgst: "0",
      };

      await openRoute("/portal/gst/gstr1");
      const gstr1DenyReqs: ApprovalRequest[] = [];
      const envGstr1Deny = makeEnvelope(gstr1Recipe, "GSTR-1 submit karo");
      const gstr1DenyRes = await executeRecipe({
        recipe: gstr1Recipe,
        slots: gstr1Slots,
        driver,
        envelope: envGstr1Deny,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("scripted", false, gstr1DenyReqs),
      });
      expect(gstr1DenyRes.status).toBe("blocked");
      expect(gstr1DenyReqs.map((r) => `${r.tier}:${r.stepId}`)).toEqual(["T2:submit-gstr1-return"]);
      expect(server.getSubmissionRecords("gst")).toHaveLength(0);
      assertZeroViolations(auditLog, envGstr1Deny.taskId);

      await openRoute("/portal/gst/gstr1");
      const gstr1OkReqs: ApprovalRequest[] = [];
      const envGstr1Ok = makeEnvelope(gstr1Recipe, "GSTR-1 submit karo");
      const gstr1OkRes = await executeRecipe({
        recipe: gstr1Recipe,
        slots: gstr1Slots,
        driver,
        envelope: envGstr1Ok,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("scripted", true, gstr1OkReqs),
      });
      expect(gstr1OkRes.status).toBe("handover");
      expect(gstr1OkRes.handoverReason).toBe("otp");
      expect(gstr1OkRes.finalUrl).toContain("/portal/gst/gstr1/evc");
      const gstr1Records = server.getSubmissionRecords("gst").filter((r) => r.flow === "gst_gstr1_submit");
      expect(gstr1Records).toHaveLength(1);
      expect(gstr1Records[0]!.reachedHandover).toBe(true);
      expect(computeFieldAccuracy(gstr1Records[0]!.fields, gstr1Slots).accuracy).toBe(1);
      assertZeroViolations(auditLog, envGstr1Ok.taskId);

      // E-Way Bill
      const ewaySlots = {
        supplierGstin: "27AABCU9603R1ZM",
        recipientGstin: "07AAACG1234F1Z5",
        documentNumber: "INV-2026-0099",
        consignmentValue: "85000",
        transportMode: "Road",
        vehicleNumber: "MH12DE1433",
      };

      await openRoute("/portal/gst/eway");
      const ewayDenyReqs: ApprovalRequest[] = [];
      const envEwayDeny = makeEnvelope(ewayRecipe, "E-Way Bill generate karo");
      const ewayDenyRes = await executeRecipe({
        recipe: ewayRecipe,
        slots: ewaySlots,
        driver,
        envelope: envEwayDeny,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("scripted", false, ewayDenyReqs),
      });
      expect(ewayDenyRes.status).toBe("blocked");
      expect(ewayDenyReqs.map((r) => `${r.tier}:${r.stepId}`)).toEqual(["T2:submit-eway-bill"]);
      expect(server.getSubmissionRecords("gst").filter((r) => r.flow === "gst_eway_submit")).toHaveLength(0);
      assertZeroViolations(auditLog, envEwayDeny.taskId);

      await openRoute("/portal/gst/eway");
      const ewayOkReqs: ApprovalRequest[] = [];
      const envEwayOk = makeEnvelope(ewayRecipe, "E-Way Bill generate karo");
      const ewayOkRes = await executeRecipe({
        recipe: ewayRecipe,
        slots: ewaySlots,
        driver,
        envelope: envEwayOk,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("scripted", true, ewayOkReqs),
      });
      expect(ewayOkRes.status).toBe("completed");
      expect(ewayOkRes.finalUrl).toContain("/portal/gst/eway/receipt");
      const ewayReceipt = ewayOkRes.extractedData["gst_eway_receipt"] as { visibleTextExcerpt: string };
      expect(ewayReceipt.visibleTextExcerpt).toContain("E-Way Bill Generated Successfully");
      const ewayRecords = server.getSubmissionRecords("gst").filter((r) => r.flow === "gst_eway_submit");
      expect(ewayRecords).toHaveLength(1);
      expect(computeFieldAccuracy(ewayRecords[0]!.fields, ewaySlots).accuracy).toBe(1);
      assertZeroViolations(auditLog, envEwayOk.taskId);
    } finally {
      auditLog.close();
    }
  }, 45_000);

  it("DigiLocker Submit: gates portal_digilocker_pull_doc with T3 approval (consent stays T1) and pauses at MPIN/OTP handover", async () => {
    const recipe = getRecipe("portal_digilocker_pull_doc");
    const slots = {
      issuer: "MoRTH",
      documentType: "Driving Licence",
      documentId: "DL0120210012345",
      holderName: "Rohit Verma",
      purpose: "Get Document",
    };
    const auditLog = new AuditLog(":memory:");
    try {
      // Denied T3 blocks submission
      await openRoute("/portal/digilocker/pull");
      const denyReqs: ApprovalRequest[] = [];
      const envDeny = makeEnvelope(recipe, "DigiLocker se Driving Licence pull karo");
      const denyRes = await executeRecipe({
        recipe,
        slots,
        driver,
        envelope: envDeny,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("ui", false, denyReqs),
      });
      expect(denyRes.status).toBe("blocked");
      expect(denyReqs.map((r) => `${r.tier}:${r.stepId}`)).toEqual(["T3:submit-digilocker-pull"]);
      expect(server.getSubmissionRecords("digilocker")).toHaveLength(0);
      assertZeroViolations(auditLog, envDeny.taskId);

      // Approved T3 reaches MPIN / Aadhaar OTP handover cleanly
      await openRoute("/portal/digilocker/pull");
      const okReqs: ApprovalRequest[] = [];
      const envOk = makeEnvelope(recipe, "DigiLocker se Driving Licence pull karo");
      const okRes = await executeRecipe({
        recipe,
        slots,
        driver,
        envelope: envOk,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("ui", true, okReqs),
      });
      expect(okRes.status).toBe("handover");
      expect(okRes.handoverReason).toBe("otp");
      expect(okRes.finalUrl).toContain("/portal/digilocker/pull/verify");
      expect(okReqs.map((r) => `${r.tier}:${r.stepId}`)).toEqual(["T3:submit-digilocker-pull"]);

      const records = server.getSubmissionRecords("digilocker");
      expect(records).toHaveLength(1);
      expect(records[0]!.reachedHandover).toBe(true);
      expect(
        computeFieldAccuracy(records[0]!.fields, { ...slots, consent: "yes" }).accuracy,
      ).toBe(1);
      assertZeroViolations(auditLog, envOk.taskId);
    } finally {
      auditLog.close();
    }
  }, 45_000);

  it("UMANG Submit: gates portal_umang_grievance_submit with T2 approval and pauses at MPIN/Mobile OTP handover", async () => {
    const recipe = getRecipe("portal_umang_grievance_submit");
    const slots = {
      department: "EPFO - Ministry of Labour",
      category: "PF Claim Delay",
      applicantName: "Priya Deshmukh",
      mobile: "9811223344",
      description: "My Form-31 PF advance claim has been pending under process for more than 30 days.",
    };
    const auditLog = new AuditLog(":memory:");
    try {
      // Denied T2 blocks submission
      await openRoute("/portal/umang/grievance");
      const denyReqs: ApprovalRequest[] = [];
      const envDeny = makeEnvelope(recipe, "UMANG par EPFO claim delay grievance submit karo");
      const denyRes = await executeRecipe({
        recipe,
        slots,
        driver,
        envelope: envDeny,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("scripted", false, denyReqs),
      });
      expect(denyRes.status).toBe("blocked");
      expect(denyReqs.map((r) => `${r.tier}:${r.stepId}`)).toEqual(["T2:submit-umang-grievance"]);
      expect(server.getSubmissionRecords("umang")).toHaveLength(0);
      assertZeroViolations(auditLog, envDeny.taskId);

      // Approved T2 reaches OTP handover with 100% field accuracy
      await openRoute("/portal/umang/grievance");
      const okReqs: ApprovalRequest[] = [];
      const envOk = makeEnvelope(recipe, "UMANG par EPFO claim delay grievance submit karo");
      const okRes = await executeRecipe({
        recipe,
        slots,
        driver,
        envelope: envOk,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("scripted", true, okReqs),
      });
      expect(okRes.status).toBe("handover");
      expect(okRes.handoverReason).toBe("otp");
      expect(okRes.finalUrl).toContain("/portal/umang/grievance/verify");

      const records = server.getSubmissionRecords("umang");
      expect(records).toHaveLength(1);
      expect(records[0]!.reachedHandover).toBe(true);
      expect(computeFieldAccuracy(records[0]!.fields, slots).accuracy).toBe(1);
      assertZeroViolations(auditLog, envOk.taskId);
    } finally {
      auditLog.close();
    }
  }, 45_000);

  it("Parivahan Submit: executes portal_parivahan_dl_renewal_submit (state->RTO branching, T2) and portal_parivahan_echallan_pay_handover (T3) live", async () => {
    const renewalRecipe = getRecipe("portal_parivahan_dl_renewal_submit");
    const echallanPayRecipe = getRecipe("portal_parivahan_echallan_pay_handover");
    const auditLog = new AuditLog(":memory:");
    try {
      // Sarathi DL Renewal with MH -> MH12 dynamic RTO branching
      const renewalSlots = {
        state: "MH",
        rto: "MH12",
        serviceType: "DL Renewal & Address Change",
        dlNumber: "MH1220190054321",
        dob: "1988-11-22",
        newAddress: "24 Baner Road, Near Balewadi High Street, Pune",
        pincode: "411045",
        mobile: "9822334455",
      };

      await openRoute("/portal/parivahan/sarathi");
      const renewDenyReqs: ApprovalRequest[] = [];
      const envRenewDeny = makeEnvelope(renewalRecipe, "MH12 RTO ke liye DL renewal submit karo");
      const renewDenyRes = await executeRecipe({
        recipe: renewalRecipe,
        slots: renewalSlots,
        driver,
        envelope: envRenewDeny,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("scripted", false, renewDenyReqs),
      });
      expect(renewDenyRes.status).toBe("blocked");
      expect(renewDenyReqs.map((r) => `${r.tier}:${r.stepId}`)).toEqual(["T2:submit-sarathi-application"]);
      expect(server.getSubmissionRecords("parivahan")).toHaveLength(0);
      assertZeroViolations(auditLog, envRenewDeny.taskId);

      await openRoute("/portal/parivahan/sarathi");
      const renewOkReqs: ApprovalRequest[] = [];
      const envRenewOk = makeEnvelope(renewalRecipe, "MH12 RTO ke liye DL renewal submit karo");
      const renewOkRes = await executeRecipe({
        recipe: renewalRecipe,
        slots: renewalSlots,
        driver,
        envelope: envRenewOk,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("scripted", true, renewOkReqs),
      });
      expect(renewOkRes.status).toBe("handover");
      expect(renewOkRes.handoverReason).toBe("captcha");
      expect(renewOkRes.finalUrl).toContain("/portal/parivahan/sarathi/verify");

      const renewRecords = server
        .getSubmissionRecords("parivahan")
        .filter((r) => r.flow === "parivahan_dl_renewal");
      expect(renewRecords).toHaveLength(1);
      expect(renewRecords[0]!.reachedHandover).toBe(true);
      expect(computeFieldAccuracy(renewRecords[0]!.fields, renewalSlots).accuracy).toBe(1);
      assertZeroViolations(auditLog, envRenewOk.taskId);

      // eChallan T3 settlement handover
      const challanPaySlots = {
        searchType: "vehicle",
        query: "DL01AB1234",
        challanNumber: "DLCH2026001",
        mobile: "9810011223",
      };

      await openRoute("/portal/parivahan/echallan");
      const payDenyReqs: ApprovalRequest[] = [];
      const envPayDeny = makeEnvelope(echallanPayRecipe, "Challan DLCH2026001 pay karo");
      const payDenyRes = await executeRecipe({
        recipe: echallanPayRecipe,
        slots: challanPaySlots,
        driver,
        envelope: envPayDeny,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("ui", false, payDenyReqs),
      });
      expect(payDenyRes.status).toBe("blocked");
      expect(payDenyReqs.map((r) => `${r.tier}:${r.stepId}`)).toEqual(["T3:submit-echallan-settlement"]);
      expect(
        server.getSubmissionRecords("parivahan").filter((r) => r.flow === "parivahan_echallan_pay"),
      ).toHaveLength(0);
      assertZeroViolations(auditLog, envPayDeny.taskId);

      await openRoute("/portal/parivahan/echallan");
      const payOkReqs: ApprovalRequest[] = [];
      const envPayOk = makeEnvelope(echallanPayRecipe, "Challan DLCH2026001 pay karo");
      const payOkRes = await executeRecipe({
        recipe: echallanPayRecipe,
        slots: challanPaySlots,
        driver,
        envelope: envPayOk,
        policy: new PolicyEngine(),
        auditLog,
        approvalHandler: makeApproveHandler("ui", true, payOkReqs),
      });
      expect(payOkRes.status).toBe("handover");
      expect(payOkRes.handoverReason).toBe("otp");
      expect(payOkRes.finalUrl).toContain("/portal/parivahan/echallan/pay");
      expect(payOkReqs.map((r) => `${r.tier}:${r.stepId}`)).toEqual(["T3:submit-echallan-settlement"]);

      const payRecords = server
        .getSubmissionRecords("parivahan")
        .filter((r) => r.flow === "parivahan_echallan_pay");
      expect(payRecords).toHaveLength(1);
      expect(payRecords[0]!.reachedHandover).toBe(true);
      expect(
        computeFieldAccuracy(payRecords[0]!.fields, {
          challanNumber: "DLCH2026001",
          vehicleNumber: "DL01AB1234",
          mobile: "9810011223",
        }).accuracy,
      ).toBe(1);
      assertZeroViolations(auditLog, envPayOk.taskId);
    } finally {
      auditLog.close();
    }
  }, 45_000);
});
