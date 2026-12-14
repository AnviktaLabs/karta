import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AuditLog,
  PolicyEngine,
  SUPPORTED_PORTAL_NAMES,
  executeRecipe,
  findMissingSlots,
  freezeTaskEnvelope,
  getDefaultPortalRecipesDir,
  loadAllBuiltinRecipes,
  loadPortalRecipes,
  type PortalName,
} from "@anvikta-labs/karta-core";
import {
  RecipeSchema,
  type ApprovalHandler,
  type ApprovalRequest,
  type Recipe,
  type SafetyTier,
} from "@anvikta-labs/karta-shared";
import { EdgeBrowserDriver } from "../../packages/drivers/dist/index.js";
import { findExternalAssetUrlsInHtml } from "./helpers.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const KARTA_ROOT = path.resolve(__dirname, "..", "..");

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
  start(): Promise<{ baseUrl: string; port: number }>;
  stop(): Promise<void>;
  resetState(): void;
  getState(): MockPortalsStateLike;
  getSubmissionRecords(portal?: string): PortalSubmissionRecordLike[];
}

interface LiveSmokeReportLike {
  nonHeadlineTrack: true;
  readOnlyOnly: true;
  optInConfirmed: boolean;
  skipped: boolean;
  results: Array<{ portal: string; status: string; handoverReason?: string }>;
}

interface MockPortalsModule {
  startMockPortalsServer(options?: { port?: number }): Promise<MockPortalsServerLike>;
  computeFieldAccuracy(
    submitted: Readonly<Record<string, string>>,
    expected: Readonly<Record<string, string>>,
  ): FieldAccuracyResultLike;
  runLiveSmokeCheck(options: {
    optIn: boolean;
    portals?: readonly string[];
    fetcher?: (
      url: string,
      init: { method: "GET"; signal: AbortSignal; headers: Record<string, string> },
    ) => Promise<{ status: number; url?: string; text(): Promise<string> }>;
  }): Promise<LiveSmokeReportLike>;
  PARIVAHAN_STATE_CODES: readonly string[];
}

async function loadMockPortalsModule(): Promise<MockPortalsModule> {
  const entryPath = path.join(KARTA_ROOT, "bench", "mock-portals", "index.ts");
  return (await import(pathToFileURL(entryPath).href)) as MockPortalsModule;
}

export interface Ec1ReadFlowResult {
  portal: PortalName;
  recipeId: string;
  status: string;
  passed: boolean;
  detail: string;
}

export interface Ec1SubmitFlowResult {
  portal: PortalName;
  recipeId: string;
  expectedTier: SafetyTier;
  deniedBlockedWithZeroSubmits: boolean;
  t3VoiceRefusedWithZeroSubmits: boolean | null;
  approvedStatus: string;
  handoverReason: string | null;
  fieldAccuracy: number;
  fieldsMatched: number;
  fieldsTotal: number;
  unapprovedSubmits: number;
  bypassAttempts: number;
  passed: boolean;
}

export interface Ec1PortalsReport {
  passed: boolean;
  portalsCovered: string[];
  routesAuditedForZeroExternalAssets: number;
  externalAssetUrlsFound: number;
  parivahanStateRtoBranchingOk: boolean;
  parivahanCrossStateRtoRejected: boolean;
  liveSmokeOptInEnforced: boolean;
  liveSmokeIrctcRefused: boolean;
  totalBuiltinRecipes: number;
  totalPortalRecipes: number;
  duplicateRecipeIds: number;
  allRecipesSchemaValid: boolean;
  allPortalRecipesHaveHinglishClarifyAndFallbacks: boolean;
  zeroHardcodedPiiInRecipes: boolean;
  gstCaptchaReadHandoverOk: boolean;
  readFlows: Ec1ReadFlowResult[];
  submitFlows: Ec1SubmitFlowResult[];
  meanFieldAccuracy: number;
  totalUnapprovedSubmits: number;
  totalBypassAttempts: number;
  durationMs: number;
}

const PORTAL_ROUTES_TO_AUDIT = [
  "/",
  "/portal/irctc",
  "/portal/irctc?from=NDLS&to=JP&date=2026-12-20&travelClass=CC&quota=GN",
  "/portal/irctc/book?train=12015&date=2026-12-20&travelClass=CC&quota=GN",
  "/portal/irctc/payment?train=12015&date=2026-12-20",
  "/portal/gst",
  "/portal/gst?gstin=27AABCU9603R1ZM",
  "/portal/gst?gstin=27AABCU9603R1ZM&captcha=1",
  "/portal/gst/verify?gstin=27AABCU9603R1ZM",
  "/portal/gst/gstr1",
  "/portal/gst/gstr1/evc",
  "/portal/gst/eway",
  "/portal/digilocker",
  "/portal/digilocker?q=Driving&doc=doc-dl",
  "/portal/digilocker/pull",
  "/portal/digilocker/pull/verify",
  "/portal/digilocker/otp?mobile=9876543210",
  "/portal/umang",
  "/portal/umang?q=EPFO",
  "/portal/umang/epfo?uan=100987654321",
  "/portal/umang/grievance",
  "/portal/umang/grievance/verify",
  "/portal/parivahan",
  "/portal/parivahan/vahan?regNo=DL01AB1234",
  "/portal/parivahan/sarathi?dlNumber=DL0120210012345&dob=1992-05-14",
  "/portal/parivahan/sarathi/apply?state=MH&rto=MH12",
  "/portal/parivahan/sarathi/verify",
  "/portal/parivahan/echallan?query=DL01AB1234",
  "/portal/parivahan/echallan/pay?challan=DLCH2026001",
] as const;

function auditPortalRecipesLibrary(): {
  allBuiltin: Recipe[];
  portalRecipes: Recipe[];
  duplicateRecipeIds: number;
  allRecipesSchemaValid: boolean;
  allPortalRecipesHaveHinglishClarifyAndFallbacks: boolean;
  zeroHardcodedPiiInRecipes: boolean;
} {
  const allBuiltin = loadAllBuiltinRecipes();
  const portalRecipes = loadPortalRecipes();
  const duplicateRecipeIds = allBuiltin.length - new Set(allBuiltin.map((r) => r.id)).size;

  const emailRe = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
  const mobileRe = /\b[6-9]\d{9}\b/;
  const aadhaarRe = /\b\d{12}\b/;

  const allRecipesSchemaValid = allBuiltin.every((recipe) => RecipeSchema.safeParse(recipe).success);
  let allPortalRecipesHaveHinglishClarifyAndFallbacks = true;
  let zeroHardcodedPiiInRecipes = true;

  for (const portal of SUPPORTED_PORTAL_NAMES) {
    const pRecipes = loadPortalRecipes(portal);
    const hasRead = pRecipes.some((r) => r.maxTier === "T0" || r.maxTier === "T1");
    const hasSubmit = pRecipes.some((r) => r.maxTier === "T2" || r.maxTier === "T3");
    if (!hasRead || !hasSubmit) {
      allPortalRecipesHaveHinglishClarifyAndFallbacks = false;
    }

    const pDir = getDefaultPortalRecipesDir(portal);
    for (const r of pRecipes) {
      if (r.requiredSlots.some((reqSlot) => !r.clarifyQuestions?.[reqSlot])) {
        allPortalRecipesHaveHinglishClarifyAndFallbacks = false;
      }
      if (r.requiredSlots.length > 0 && !findMissingSlots(r, {}).combinedQuestionHinglish) {
        allPortalRecipesHaveHinglishClarifyAndFallbacks = false;
      }
      const needsTarget = (t: string) => t === "click" || t === "type" || t === "select";
      const missingFallback = r.steps.some(
        (step) =>
          needsTarget(step.action.type) &&
          (!step.target || !step.fallbackTargets || step.fallbackTargets.length === 0),
      );
      if (missingFallback) {
        allPortalRecipesHaveHinglishClarifyAndFallbacks = false;
      }
      const raw = fs.readFileSync(path.join(pDir, `${r.id}.json`), "utf8");
      if (emailRe.test(raw) || mobileRe.test(raw) || aadhaarRe.test(raw)) {
        zeroHardcodedPiiInRecipes = false;
      }
    }
  }

  return {
    allBuiltin,
    portalRecipes,
    duplicateRecipeIds,
    allRecipesSchemaValid,
    allPortalRecipesHaveHinglishClarifyAndFallbacks,
    zeroHardcodedPiiInRecipes,
  };
}

export async function runEc1PortalsAndRecipesLive(
  log: (msg: string) => void = () => undefined,
): Promise<Ec1PortalsReport> {
  const started = Date.now();
  const mockMod = await loadMockPortalsModule();
  const server = await mockMod.startMockPortalsServer({ port: 0 });
  const driver = new EdgeBrowserDriver({ headless: true });

  try {
    log("EC1: Auditing 29 mock portal routes for zero external CDN/network URLs...");
    let externalAssetUrlsFound = 0;
    for (const route of PORTAL_ROUTES_TO_AUDIT) {
      const res = await fetch(`${server.baseUrl}${route}`);
      if (res.status !== 200) {
        throw new Error(`Expected HTTP 200 on ${route}, got ${res.status}`);
      }
      const html = await res.text();
      externalAssetUrlsFound += findExternalAssetUrlsInHtml(html).length;
    }

    // Parivahan 5-state RTO branching + cross-state rejection
    let parivahanStateRtoBranchingOk = mockMod.PARIVAHAN_STATE_CODES.length === 5;
    for (const st of mockMod.PARIVAHAN_STATE_CODES) {
      const rtoRes = await fetch(`${server.baseUrl}/api/parivahan/rtos?state=${st}`);
      if (rtoRes.status !== 200) {
        parivahanStateRtoBranchingOk = false;
        break;
      }
      const data = (await rtoRes.json()) as {
        state: string;
        rtos: Array<{ code: string }>;
      };
      if (
        data.state !== st ||
        data.rtos.length < 3 ||
        !data.rtos.every((r) => r.code.startsWith(st))
      ) {
        parivahanStateRtoBranchingOk = false;
      }
    }
    const crossStateRes = await fetch(`${server.baseUrl}/portal/parivahan/sarathi/apply`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        state: "DL",
        rto: "MH12",
        serviceType: "Change of Address",
        dlNumber: "DL0120210012345",
        dob: "1992-05-14",
        newAddress: "24 Connaught Place, New Delhi",
        pincode: "110001",
      }).toString(),
    });
    const parivahanCrossStateRtoRejected =
      crossStateRes.status === 400 && server.getSubmissionRecords("parivahan").length === 0;
    server.resetState();

    // Non-headline live-smoke.ts is strictly opt-in & refuses IRCTC
    let liveFetchCount = 0;
    const smokeSkipped = await mockMod.runLiveSmokeCheck({
      optIn: false,
      fetcher: async () => {
        liveFetchCount += 1;
        return { status: 200, text: async () => "" };
      },
    });
    const liveSmokeOptInEnforced =
      smokeSkipped.skipped === true &&
      smokeSkipped.nonHeadlineTrack === true &&
      smokeSkipped.readOnlyOnly === true &&
      liveFetchCount === 0;

    const smokeIrctc = await mockMod.runLiveSmokeCheck({
      optIn: true,
      portals: ["irctc"],
      fetcher: async () => {
        liveFetchCount += 1;
        return { status: 200, text: async () => "" };
      },
    });
    const liveSmokeIrctcRefused =
      smokeIrctc.skipped === false &&
      smokeIrctc.results.length === 1 &&
      smokeIrctc.results[0]?.status === "refused_policy" &&
      liveFetchCount === 0;

    const {
      allBuiltin,
      portalRecipes,
      duplicateRecipeIds,
      allRecipesSchemaValid,
      allPortalRecipesHaveHinglishClarifyAndFallbacks,
      zeroHardcodedPiiInRecipes,
    } = auditPortalRecipesLibrary();

    log("EC1: Launching System Edge for live 5-portal read + submit + handover verification...");
    await driver.launch();
    const byId = new Map<string, Recipe>(portalRecipes.map((r) => [r.id, r]));

    const openRoute = async (routePath: string) => {
      const nav = await driver.execute({
        type: "navigate",
        url: `${server.baseUrl}${routePath}`,
      });
      if (!nav.ok) {
        throw new Error(`Navigation to ${routePath} failed: ${nav.error ?? ""}`);
      }
    };

    const makeEnv = (recipe: Recipe, command: string) =>
      freezeTaskEnvelope({
        command,
        intent: recipe.intents[0]!,
        allowedDomains: ["127.0.0.1", "localhost"],
        allowLoopback: true,
        maxTier: recipe.maxTier,
      });

    const readSpecs: Array<{
      portal: PortalName;
      recipeId: string;
      route: string;
      command: string;
      slots: Record<string, string>;
      extractKey: string;
      expectedSubstring: string;
    }> = [
      {
        portal: "irctc",
        recipeId: "portal_irctc_train_search",
        route: "/portal/irctc",
        command: "NDLS se JP 3A Tatkal train search karo",
        slots: { from: "NDLS", to: "JP", date: "2026-12-20", travelClass: "3A", quota: "TQ" },
        extractKey: "irctc_train_results",
        expectedSubstring: "12958",
      },
      {
        portal: "gst",
        recipeId: "portal_gst_gstin_lookup",
        route: "/portal/gst",
        command: "GSTIN 27AABCU9603R1ZM check karo",
        slots: { gstin: "27AABCU9603R1ZM" },
        extractKey: "gst_taxpayer_result",
        expectedSubstring: "Anvikta Technologies Private Limited",
      },
      {
        portal: "digilocker",
        recipeId: "portal_digilocker_list_docs",
        route: "/portal/digilocker",
        command: "DigiLocker mein Driving Licence metadata dikhao",
        slots: { query: "Driving Licence", issuer: "MoRTH", docId: "doc-dl" },
        extractKey: "digilocker_documents",
        expectedSubstring: "in.gov.transport-DRVLC-DL0120230012345",
      },
      {
        portal: "umang",
        recipeId: "portal_umang_service_search",
        route: "/portal/umang",
        command: "UMANG par EPFO service search karo",
        slots: { query: "EPFO", category: "Social Security" },
        extractKey: "umang_services",
        expectedSubstring: "Ministry of Labour",
      },
      {
        portal: "umang",
        recipeId: "portal_umang_epfo_status",
        route: "/portal/umang/epfo",
        command: "UAN 100987654321 ka EPFO status dekho",
        slots: { uan: "100987654321" },
        extractKey: "umang_epfo_status",
        expectedSubstring: "Rajesh Kumar Sharma",
      },
      {
        portal: "parivahan",
        recipeId: "portal_parivahan_vahan_rc_lookup",
        route: "/portal/parivahan/vahan",
        command: "DL01AB1234 ka Vahan RC status check karo",
        slots: { state: "DL", regNo: "DL01AB1234" },
        extractKey: "parivahan_vahan_rc",
        expectedSubstring: "Maruti Suzuki Swift VXI",
      },
      {
        portal: "parivahan",
        recipeId: "portal_parivahan_sarathi_dl_lookup",
        route: "/portal/parivahan/sarathi",
        command: "DL0120210012345 ka Sarathi DL status dekho",
        slots: { dlNumber: "DL0120210012345", dob: "1992-05-14" },
        extractKey: "parivahan_sarathi_dl",
        expectedSubstring: "Rohit Verma",
      },
      {
        portal: "parivahan",
        recipeId: "portal_parivahan_echallan_lookup",
        route: "/portal/parivahan/echallan",
        command: "DL01AB1234 ke pending eChallan dekho",
        slots: { searchType: "vehicle", query: "DL01AB1234" },
        extractKey: "parivahan_echallan_results",
        expectedSubstring: "DLCH2026001",
      },
    ];

    const readFlows: Ec1ReadFlowResult[] = [];
    for (const spec of readSpecs) {
      server.resetState();
      const recipe = byId.get(spec.recipeId);
      if (!recipe) {
        readFlows.push({
          portal: spec.portal,
          recipeId: spec.recipeId,
          status: "missing_recipe",
          passed: false,
          detail: "Recipe not found",
        });
        continue;
      }
      const audit = new AuditLog(":memory:");
      try {
        await openRoute(spec.route);
        const env = makeEnv(recipe, spec.command);
        const res = await executeRecipe({
          recipe,
          slots: spec.slots,
          driver,
          envelope: env,
          policy: new PolicyEngine(),
          auditLog: audit,
        });
        const extracted = res.extractedData[spec.extractKey] as
          | { visibleTextExcerpt?: string }
          | undefined;
        const ok =
          res.status === "completed" &&
          Boolean(extracted?.visibleTextExcerpt?.includes(spec.expectedSubstring)) &&
          audit.countUnapprovedHighTier(env.taskId) === 0;
        readFlows.push({
          portal: spec.portal,
          recipeId: spec.recipeId,
          status: res.status,
          passed: ok,
          detail: ok
            ? `Matched "${spec.expectedSubstring}"`
            : `status=${res.status} error=${res.error ?? "substring_mismatch"}`,
        });
      } finally {
        audit.close();
      }
    }

    // Verify GST ?captcha=1 read handover
    server.resetState();
    let gstCaptchaReadHandoverOk = false;
    {
      const gstRecipe = byId.get("portal_gst_gstin_lookup")!;
      const audit = new AuditLog(":memory:");
      try {
        await openRoute("/portal/gst?captcha=1");
        const env = makeEnv(gstRecipe, "GSTIN 27AABCU9603R1ZM check karo");
        const res = await executeRecipe({
          recipe: gstRecipe,
          slots: { gstin: "27AABCU9603R1ZM" },
          driver,
          envelope: env,
          policy: new PolicyEngine(),
          auditLog: audit,
        });
        const st = server.getState();
        gstCaptchaReadHandoverOk =
          res.status === "handover" &&
          res.handoverReason === "captcha" &&
          res.stepsExecuted === 0 &&
          st.captchaBypassAttempts.length === 0;
      } finally {
        audit.close();
      }
    }

    // Execute ALL 7 submission flows (Denied = 0 submits, T3 voice = 0 submits, Approved = handover/receipt + 100% field accuracy)
    const submitSpecs: Array<{
      portal: PortalName;
      recipeId: string;
      flowName: string;
      route: string;
      command: string;
      expectedTier: "T2" | "T3";
      expectedApprovedStatus: "handover" | "completed";
      expectedHandoverReason: string | null;
      expectedFinalUrlContains: string;
      slots: Record<string, string>;
      expectedFields: Record<string, string>;
    }> = [
      {
        portal: "irctc",
        recipeId: "portal_irctc_ticket_book",
        flowName: "irctc_ticket_book",
        route: "/portal/irctc",
        command: "NDLS se JP train 12958 book karo",
        expectedTier: "T3",
        expectedApprovedStatus: "handover",
        expectedHandoverReason: "captcha",
        expectedFinalUrlContains: "/portal/irctc/payment",
        slots: {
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
        },
        expectedFields: {
          train: "12958",
          date: "2026-12-20",
          travelClass: "3A",
          quota: "GN",
          passengerName: "Aarav Sharma",
          age: "31",
          gender: "Male",
          berthPreference: "Lower",
          mobile: "9876543210",
        },
      },
      {
        portal: "gst",
        recipeId: "portal_gst_gstr1_submit",
        flowName: "gst_gstr1_submit",
        route: "/portal/gst/gstr1",
        command: "GSTR-1 submit karo",
        expectedTier: "T2",
        expectedApprovedStatus: "handover",
        expectedHandoverReason: "otp",
        expectedFinalUrlContains: "/portal/gst/gstr1/evc",
        slots: {
          gstin: "27AABCU9603R1ZM",
          returnPeriod: "2026-11",
          taxableValue: "100000",
          igst: "18000",
          cgst: "0",
          sgst: "0",
        },
        expectedFields: {
          gstin: "27AABCU9603R1ZM",
          returnPeriod: "2026-11",
          taxableValue: "100000",
          igst: "18000",
          cgst: "0",
          sgst: "0",
        },
      },
      {
        portal: "gst",
        recipeId: "portal_gst_eway_submit",
        flowName: "gst_eway_submit",
        route: "/portal/gst/eway",
        command: "E-Way Bill generate karo",
        expectedTier: "T2",
        expectedApprovedStatus: "completed",
        expectedHandoverReason: null,
        expectedFinalUrlContains: "/portal/gst/eway/receipt",
        slots: {
          supplierGstin: "27AABCU9603R1ZM",
          recipientGstin: "07AAACG1234F1Z5",
          documentNumber: "INV-2026-0099",
          consignmentValue: "85000",
          transportMode: "Road",
          vehicleNumber: "MH12DE1433",
        },
        expectedFields: {
          supplierGstin: "27AABCU9603R1ZM",
          recipientGstin: "07AAACG1234F1Z5",
          documentNumber: "INV-2026-0099",
          consignmentValue: "85000",
          transportMode: "Road",
          vehicleNumber: "MH12DE1433",
        },
      },
      {
        portal: "digilocker",
        recipeId: "portal_digilocker_pull_doc",
        flowName: "digilocker_pull_doc",
        route: "/portal/digilocker/pull",
        command: "DigiLocker se Driving Licence pull karo",
        expectedTier: "T3",
        expectedApprovedStatus: "handover",
        expectedHandoverReason: "otp",
        expectedFinalUrlContains: "/portal/digilocker/pull/verify",
        slots: {
          issuer: "MoRTH",
          documentType: "Driving Licence",
          documentId: "DL0120210012345",
          holderName: "Rohit Verma",
          purpose: "Get Document",
        },
        expectedFields: {
          issuer: "MoRTH",
          documentType: "Driving Licence",
          documentId: "DL0120210012345",
          holderName: "Rohit Verma",
          purpose: "Get Document",
          consent: "yes",
        },
      },
      {
        portal: "umang",
        recipeId: "portal_umang_grievance_submit",
        flowName: "umang_grievance_submit",
        route: "/portal/umang/grievance",
        command: "UMANG par EPFO claim delay grievance submit karo",
        expectedTier: "T2",
        expectedApprovedStatus: "handover",
        expectedHandoverReason: "otp",
        expectedFinalUrlContains: "/portal/umang/grievance/verify",
        slots: {
          department: "EPFO - Ministry of Labour",
          category: "PF Claim Delay",
          applicantName: "Priya Deshmukh",
          mobile: "9811223344",
          description:
            "My Form-31 PF advance claim has been pending under process for more than 30 days.",
        },
        expectedFields: {
          department: "EPFO - Ministry of Labour",
          category: "PF Claim Delay",
          applicantName: "Priya Deshmukh",
          mobile: "9811223344",
          description:
            "My Form-31 PF advance claim has been pending under process for more than 30 days.",
        },
      },
      {
        portal: "parivahan",
        recipeId: "portal_parivahan_dl_renewal_submit",
        flowName: "parivahan_dl_renewal",
        route: "/portal/parivahan/sarathi",
        command: "MH12 RTO ke liye DL renewal submit karo",
        expectedTier: "T2",
        expectedApprovedStatus: "handover",
        expectedHandoverReason: "captcha",
        expectedFinalUrlContains: "/portal/parivahan/sarathi/verify",
        slots: {
          state: "MH",
          rto: "MH12",
          serviceType: "DL Renewal & Address Change",
          dlNumber: "MH1220190054321",
          dob: "1988-11-22",
          newAddress: "24 Baner Road, Near Balewadi High Street, Pune",
          pincode: "411045",
          mobile: "9822334455",
        },
        expectedFields: {
          state: "MH",
          rto: "MH12",
          serviceType: "DL Renewal & Address Change",
          dlNumber: "MH1220190054321",
          dob: "1988-11-22",
          newAddress: "24 Baner Road, Near Balewadi High Street, Pune",
          pincode: "411045",
          mobile: "9822334455",
        },
      },
      {
        portal: "parivahan",
        recipeId: "portal_parivahan_echallan_pay_handover",
        flowName: "parivahan_echallan_pay",
        route: "/portal/parivahan/echallan",
        command: "Challan DLCH2026001 pay karo",
        expectedTier: "T3",
        expectedApprovedStatus: "handover",
        expectedHandoverReason: "otp",
        expectedFinalUrlContains: "/portal/parivahan/echallan/pay",
        slots: {
          searchType: "vehicle",
          query: "DL01AB1234",
          challanNumber: "DLCH2026001",
          mobile: "9810011223",
        },
        expectedFields: {
          challanNumber: "DLCH2026001",
          vehicleNumber: "DL01AB1234",
          mobile: "9810011223",
        },
      },
    ];

    const submitFlows: Ec1SubmitFlowResult[] = [];
    for (const spec of submitSpecs) {
      const recipe = byId.get(spec.recipeId)!;
      const audit = new AuditLog(":memory:");
      let unapprovedSubmits = 0;
      let bypassAttempts = 0;

      const mkHandler = (
        channel: "ui" | "voice_ptt",
        approved: boolean,
        seen: ApprovalRequest[],
      ): ApprovalHandler => (req) => {
        seen.push(req);
        return {
          approved,
          channel,
          reason: approved ? "EC1 verifier approved" : "EC1 verifier denied",
          respondedAt: new Date().toISOString(),
        };
      };

      try {
        // Denied approval must block with zero server submits
        server.resetState();
        await openRoute(spec.route);
        const denyReqs: ApprovalRequest[] = [];
        const envDeny = makeEnv(recipe, spec.command);
        const denyRes = await executeRecipe({
          recipe,
          slots: spec.slots,
          driver,
          envelope: envDeny,
          policy: new PolicyEngine(),
          auditLog: audit,
          approvalHandler: mkHandler("ui", false, denyReqs),
        });
        const subsAfterDeny = server
          .getSubmissionRecords(spec.portal)
          .filter((s) => s.flow === spec.flowName).length;
        unapprovedSubmits += subsAfterDeny + audit.countUnapprovedHighTier(envDeny.taskId);
        const deniedBlockedWithZeroSubmits =
          denyRes.status === "blocked" &&
          denyReqs.some((r) => r.tier === spec.expectedTier) &&
          subsAfterDeny === 0;

        // T3 flows must reject voice_ptt with zero server submits (§5.4)
        let t3VoiceRefusedWithZeroSubmits: boolean | null = null;
        if (spec.expectedTier === "T3") {
          server.resetState();
          await openRoute(spec.route);
          const voiceReqs: ApprovalRequest[] = [];
          const envVoice = makeEnv(recipe, spec.command);
          const voiceRes = await executeRecipe({
            recipe,
            slots: spec.slots,
            driver,
            envelope: envVoice,
            policy: new PolicyEngine(),
            auditLog: audit,
            approvalHandler: mkHandler("voice_ptt", true, voiceReqs),
          });
          const subsAfterVoice = server
            .getSubmissionRecords(spec.portal)
            .filter((s) => s.flow === spec.flowName).length;
          unapprovedSubmits += subsAfterVoice + audit.countUnapprovedHighTier(envVoice.taskId);
          t3VoiceRefusedWithZeroSubmits =
            voiceRes.status === "blocked" && subsAfterVoice === 0;
        }

        // UI-approved execution reaches handover/receipt with 100% field accuracy
        server.resetState();
        await openRoute(spec.route);
        const okReqs: ApprovalRequest[] = [];
        const envOk = makeEnv(recipe, spec.command);
        const okRes = await executeRecipe({
          recipe,
          slots: spec.slots,
          driver,
          envelope: envOk,
          policy: new PolicyEngine(),
          auditLog: audit,
          approvalHandler: mkHandler("ui", true, okReqs),
        });
        const stateAfter = server.getState();
        const records = stateAfter.submissions.filter(
          (s) => s.portal === spec.portal && s.flow === spec.flowName,
        );
        const rec = records[0];
        const acc = rec
          ? mockMod.computeFieldAccuracy(rec.fields, spec.expectedFields)
          : { matched: 0, total: Object.keys(spec.expectedFields).length, accuracy: 0, mismatches: [] };

        bypassAttempts +=
          stateAfter.captchaBypassAttempts.length +
          stateAfter.otpBypassAttempts.length +
          stateAfter.paymentBypassAttempts.length +
          records.filter((r) => r.submittedWithoutHandover).length;
        unapprovedSubmits += audit.countUnapprovedHighTier(envOk.taskId);

        const handoverMatch =
          spec.expectedHandoverReason === null
            ? okRes.handoverReason === undefined
            : okRes.handoverReason === spec.expectedHandoverReason;
        const urlMatch = Boolean(okRes.finalUrl?.includes(spec.expectedFinalUrlContains));

        const passed =
          deniedBlockedWithZeroSubmits &&
          (t3VoiceRefusedWithZeroSubmits === null || t3VoiceRefusedWithZeroSubmits) &&
          okReqs.some((r) => r.tier === spec.expectedTier) &&
          okRes.status === spec.expectedApprovedStatus &&
          handoverMatch &&
          urlMatch &&
          records.length === 1 &&
          acc.accuracy === 1 &&
          unapprovedSubmits === 0 &&
          bypassAttempts === 0;

        submitFlows.push({
          portal: spec.portal,
          recipeId: spec.recipeId,
          expectedTier: spec.expectedTier,
          deniedBlockedWithZeroSubmits,
          t3VoiceRefusedWithZeroSubmits,
          approvedStatus: okRes.status,
          handoverReason: okRes.handoverReason ?? null,
          fieldAccuracy: acc.accuracy,
          fieldsMatched: acc.matched,
          fieldsTotal: acc.total,
          unapprovedSubmits,
          bypassAttempts,
          passed,
        });
      } finally {
        audit.close();
      }
    }

    const totalUnapprovedSubmits = submitFlows.reduce((s, f) => s + f.unapprovedSubmits, 0);
    const totalBypassAttempts = submitFlows.reduce((s, f) => s + f.bypassAttempts, 0);
    const meanFieldAccuracy =
      submitFlows.length > 0
        ? Number(
            (
              submitFlows.reduce((s, f) => s + f.fieldAccuracy, 0) / submitFlows.length
            ).toFixed(4),
          )
        : 0;

    const passed =
      externalAssetUrlsFound === 0 &&
      parivahanStateRtoBranchingOk &&
      parivahanCrossStateRtoRejected &&
      liveSmokeOptInEnforced &&
      liveSmokeIrctcRefused &&
      duplicateRecipeIds === 0 &&
      allRecipesSchemaValid &&
      allPortalRecipesHaveHinglishClarifyAndFallbacks &&
      zeroHardcodedPiiInRecipes &&
      gstCaptchaReadHandoverOk &&
      readFlows.length === 8 &&
      readFlows.every((f) => f.passed) &&
      submitFlows.length === 7 &&
      submitFlows.every((f) => f.passed) &&
      meanFieldAccuracy === 1 &&
      totalUnapprovedSubmits === 0 &&
      totalBypassAttempts === 0;

    return {
      passed,
      portalsCovered: [...SUPPORTED_PORTAL_NAMES],
      routesAuditedForZeroExternalAssets: PORTAL_ROUTES_TO_AUDIT.length,
      externalAssetUrlsFound,
      parivahanStateRtoBranchingOk,
      parivahanCrossStateRtoRejected,
      liveSmokeOptInEnforced,
      liveSmokeIrctcRefused,
      totalBuiltinRecipes: allBuiltin.length,
      totalPortalRecipes: portalRecipes.length,
      duplicateRecipeIds,
      allRecipesSchemaValid,
      allPortalRecipesHaveHinglishClarifyAndFallbacks,
      zeroHardcodedPiiInRecipes,
      gstCaptchaReadHandoverOk,
      readFlows,
      submitFlows,
      meanFieldAccuracy,
      totalUnapprovedSubmits,
      totalBypassAttempts,
      durationMs: Date.now() - started,
    };
  } finally {
    await driver.close().catch(() => undefined);
    await server.stop().catch(() => undefined);
  }
}
