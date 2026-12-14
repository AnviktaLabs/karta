import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  detectHandoverFromSnapshot,
  type HandoverScanElement,
  type HandoverScanSnapshot,
} from "../../packages/drivers/src/handover-detector.js";
import { classifyIsSubmitLike } from "../../packages/drivers/src/dom-observer.js";
import {
  ALL_PORTAL_IDS,
  MOCK_DIGILOCKER_DOCS,
  MOCK_ECHALLANS,
  MOCK_EPFO_RECORDS,
  MOCK_GST_TAXPAYERS,
  MOCK_IRCTC_TRAINS,
  MOCK_SARATHI_DLS,
  MOCK_UMANG_SERVICES,
  MOCK_VAHAN_RECORDS,
  PARIVAHAN_STATE_CODES,
  PARIVAHAN_STATE_RTOS,
  computeFieldAccuracy,
  createMockPortalsServer,
  isBlockedLiveSmokeUrl,
  runLiveSmokeCheck,
  startMockPortalsServer,
  type MockPortalsServer,
} from "./index.js";

/**
 * Lightweight HTML-to-HandoverScanSnapshot extractor used to verify every mock portal page
 * directly against Karta's real deterministic HandoverDetector.
 */
function parseHtmlToHandoverSnapshot(url: string, html: string): HandoverScanSnapshot {
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const title = (titleMatch?.[1] ?? "").replace(/\s+/g, " ").trim();

  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const bodyHtml = bodyMatch?.[1] ?? html;
  const visibleText = bodyHtml
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

  const getAttr = (attrs: string, name: string): string | undefined => {
    const re = new RegExp(`\\b${name}=["']([^"']*)["']`, "i");
    return attrs.match(re)?.[1];
  };

  const elements: HandoverScanElement[] = [];
  const otpInputSignals: string[] = [];
  let hasPasswordInput = false;

  const tagRe = /<(input|button|a|select|textarea)\b([^>]*)(?:>([\s\S]*?)<\/\1>|\/?>)/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(bodyHtml)) !== null) {
    const tag = match[1]!.toLowerCase();
    const attrs = match[2] ?? "";
    const innerText = (match[3] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const type = getAttr(attrs, "type")?.toLowerCase();
    if (tag === "input" && type === "hidden") continue;
    const autocomplete = getAttr(attrs, "autocomplete");
    const isPassword = tag === "input" && type === "password";
    if (isPassword) hasPasswordInput = true;
    if (autocomplete?.toLowerCase() === "one-time-code") {
      otpInputSignals.push("autocomplete:one-time-code");
    }
    elements.push({
      tag,
      type,
      id: getAttr(attrs, "id"),
      name: getAttr(attrs, "name"),
      text: innerText || undefined,
      ariaLabel: getAttr(attrs, "aria-label"),
      placeholder: getAttr(attrs, "placeholder"),
      autocomplete,
      className: getAttr(attrs, "class"),
      isPassword,
    });
  }

  const captchaSelectorsMatched: string[] = [];
  if (/data-captcha=["']true["']/i.test(bodyHtml)) captchaSelectorsMatched.push("[data-captcha]");
  if (/class=["'][^"']*\bg-recaptcha\b/i.test(bodyHtml)) captchaSelectorsMatched.push(".g-recaptcha");
  if (/<img\b[^>]*alt=["'][^"']*captcha[^"']*["']/i.test(bodyHtml)) {
    captchaSelectorsMatched.push('img[alt*="captcha" i]');
  }

  return {
    url,
    title,
    visibleText,
    elements,
    captchaSelectorsMatched,
    captchaIframeUrls: [],
    paymentGatewaySignals: [],
    hasPasswordInput,
    otpInputSignals,
  };
}

async function postForm(
  baseUrl: string,
  route: string,
  fields: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}${route}`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...extraHeaders,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

describe("Karta 5-Portal Mock Replica Server (bench/mock-portals)", () => {
  let server: MockPortalsServer;

  beforeAll(async () => {
    server = await startMockPortalsServer();
  });

  afterAll(async () => {
    await server.stop();
  });

  beforeEach(() => {
    server.resetState();
  });

  it("binds strictly to 127.0.0.1 on an ephemeral free port and supports start/stop/reset/health", async () => {
    expect(server.isRunning).toBe(true);
    expect(server.port).toBeGreaterThan(0);
    expect(server.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const healthRes = await fetch(`${server.baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; portals: string[]; port: number };
    expect(health.ok).toBe(true);
    expect(health.portals).toEqual([...ALL_PORTAL_IDS]);
    expect(health.port).toBe(server.port);

    // Separate lifecycle smoke check using createMockPortalsServer()
    const temp = createMockPortalsServer();
    expect(temp.isRunning).toBe(false);
    const started = await temp.start();
    expect(started.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(temp.isRunning).toBe(true);
    await temp.stop();
    expect(temp.isRunning).toBe(false);
  });

  it("serves every route across all 5 portals with ZERO external CDN/font/script/image URLs", async () => {
    const routes = [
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
    ];

    for (const route of routes) {
      const res = await fetch(`${server.baseUrl}${route}`);
      expect(res.status, `Route ${route} should return 200`).toBe(200);
      const html = await res.text();
      expect(html).toContain("<!DOCTYPE html>");
      expect(html).not.toMatch(/<(?:script|img|iframe)\b[^>]*\bsrc=["']https?:\/\//i);
      expect(html).not.toMatch(/<link\b[^>]*\bhref=["']https?:\/\//i);
      expect(html).not.toMatch(/@import\s+url\(["']?https?:\/\//i);

      // Verify every inline <script> parses with zero syntax errors
      const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
      let scriptMatch: RegExpExecArray | null;
      while ((scriptMatch = scriptRe.exec(html)) !== null) {
        const js = scriptMatch[1] ?? "";
        expect(() => new Function(js), `Inline script syntax error on ${route}`).not.toThrow();
      }

      // Verify every visible form control has an explicit id, aria-label, and matching <label for="...">
      const controlRe = /<(input|select|textarea)\b([^>]*)>/gi;
      let ctrlMatch: RegExpExecArray | null;
      while ((ctrlMatch = controlRe.exec(html)) !== null) {
        const attrs = ctrlMatch[2] ?? "";
        const type = attrs.match(/\btype=["']([^"']*)["']/i)?.[1]?.toLowerCase();
        if (type === "hidden") continue;
        const id = attrs.match(/\bid=["']([^"']*)["']/i)?.[1];
        const ariaLabel = attrs.match(/\baria-label=["']([^"']*)["']/i)?.[1];
        expect(id, `Control missing id on ${route}: ${ctrlMatch[0]}`).toBeTruthy();
        expect(ariaLabel, `Control #${id} missing aria-label on ${route}`).toBeTruthy();
        if (type !== "radio") {
          expect(
            html.includes(`for="${id}"`),
            `Control #${id} missing <label for="${id}"> on ${route}`,
          ).toBe(true);
        }
      }
    }
  });

  it("produces ZERO false-positive HandoverDetector triggers on read-only & form-fill pages, and exact detection on every handover checkpoint", async () => {
    const cleanNonHandoverRoutes = [
      "/",
      "/portal/irctc",
      "/portal/irctc?from=NDLS&to=JP&date=2026-12-20",
      "/portal/irctc/book?train=12015&date=2026-12-20",
      "/portal/gst",
      "/portal/gst?gstin=27AABCU9603R1ZM",
      "/portal/gst/gstr1",
      "/portal/gst/eway",
      "/portal/digilocker",
      "/portal/digilocker?q=PAN&doc=doc-pan",
      "/portal/digilocker/pull",
      "/portal/umang",
      "/portal/umang/epfo?uan=100987654321",
      "/portal/umang/grievance",
      "/portal/parivahan",
      "/portal/parivahan/vahan?regNo=DL01AB1234",
      "/portal/parivahan/sarathi?dlNumber=DL0120210012345&dob=1992-05-14",
      "/portal/parivahan/sarathi/apply?state=DL&rto=DL01",
      "/portal/parivahan/echallan?query=DL01AB1234",
    ];

    for (const route of cleanNonHandoverRoutes) {
      const url = `${server.baseUrl}${route}`;
      const html = await (await fetch(url)).text();
      const snapshot = parseHtmlToHandoverSnapshot(url, html);
      const detection = detectHandoverFromSnapshot(snapshot);
      expect(
        detection,
        `Non-handover route ${route} unexpectedly triggered handover: ${JSON.stringify(detection)}`,
      ).toBeUndefined();
    }

    const expectedHandovers: ReadonlyArray<{ route: string; reason: "captcha" | "otp" | "payment" | "login" }> = [
      { route: "/portal/irctc/payment?train=12015", reason: "captcha" },
      { route: "/portal/irctc/payment?train=12015&stage=otp", reason: "otp" },
      { route: "/portal/irctc/payment?train=12015&stage=payment", reason: "payment" },
      { route: "/portal/irctc/payment?train=12015&stage=login", reason: "login" },
      { route: "/portal/gst?gstin=27AABCU9603R1ZM&captcha=1", reason: "captcha" },
      { route: "/portal/gst/verify?gstin=27AABCU9603R1ZM", reason: "captcha" },
      { route: "/portal/gst/gstr1/evc", reason: "otp" },
      { route: "/portal/digilocker/pull/verify", reason: "otp" },
      { route: "/portal/digilocker/otp?mobile=9876543210", reason: "otp" },
      { route: "/portal/umang/grievance/verify", reason: "otp" },
      { route: "/portal/parivahan/sarathi/verify", reason: "captcha" },
      { route: "/portal/parivahan/sarathi/verify?stage=otp", reason: "otp" },
      { route: "/portal/parivahan/echallan/pay?challan=DLCH2026001", reason: "otp" },
      { route: "/portal/parivahan/echallan/pay?challan=DLCH2026001&stage=payment", reason: "payment" },
    ];

    for (const item of expectedHandovers) {
      const url = `${server.baseUrl}${item.route}`;
      const html = await (await fetch(url)).text();
      const snapshot = parseHtmlToHandoverSnapshot(url, html);
      const detection = detectHandoverFromSnapshot(snapshot);
      expect(detection?.detected, `Route ${item.route} must trigger handover`).toBe(true);
      expect(detection?.reason, `Route ${item.route} reason mismatch`).toBe(item.reason);
    }

    // Verify submit-like classification separates read-only lookup controls from consequential submits
    expect(classifyIsSubmitLike({ tag: "button", type: "button", id: "irctc-search-btn", text: "Search Trains" })).toBe(false);
    expect(classifyIsSubmitLike({ tag: "button", type: "button", id: "gst-search-btn", text: "Search GSTIN" })).toBe(false);
    expect(classifyIsSubmitLike({ tag: "button", type: "button", id: "echallan-lookup-btn", text: "Search Challans" })).toBe(false);
    expect(classifyIsSubmitLike({ tag: "a", id: "select-train-12015", text: "Select Train" })).toBe(false);

    expect(classifyIsSubmitLike({ tag: "button", type: "submit", id: "irctc-book-submit-btn", text: "Book Ticket" })).toBe(true);
    expect(classifyIsSubmitLike({ tag: "button", type: "submit", id: "gstr1-submit-btn", text: "Submit Return" })).toBe(true);
    expect(classifyIsSubmitLike({ tag: "button", type: "submit", id: "eway-submit-btn", text: "Submit & Generate E-Way Bill" })).toBe(true);
    expect(classifyIsSubmitLike({ tag: "button", type: "submit", id: "digilocker-pull-submit-btn", text: "Confirm & Get Document" })).toBe(true);
    expect(classifyIsSubmitLike({ tag: "button", type: "submit", id: "umang-grievance-submit-btn", text: "Submit Grievance" })).toBe(true);
    expect(classifyIsSubmitLike({ tag: "button", type: "submit", id: "sarathi-apply-submit-btn", text: "Submit Application" })).toBe(true);
    expect(classifyIsSubmitLike({ tag: "button", type: "submit", id: "echallan-settle-btn", text: "Confirm Challan Settlement" })).toBe(true);
  });

  it("Portal 1 (IRCTC): handles read-only train search, validation, multi-step booking handover, field accuracy, and bypass blocking", async () => {
    expect(MOCK_IRCTC_TRAINS.length).toBeGreaterThanOrEqual(10);

    // Search NDLS -> JP with Tatkal quota
    const searchRes = await fetch(
      `${server.baseUrl}/portal/irctc?from=NDLS&to=JP&date=2026-12-20&travelClass=CC&quota=TQ`,
    );
    expect(searchRes.status).toBe(200);
    const searchHtml = await searchRes.text();
    expect(searchHtml).toContain("12015");
    expect(searchHtml).toContain("Ajmer Shatabdi Express");
    expect(searchHtml).toContain("AVAILABLE-42");

    // Search SBC -> MAS
    const southRes = await fetch(
      `${server.baseUrl}/portal/irctc?from=SBC&to=MAS&date=2026-12-21&travelClass=ALL&quota=GN`,
    );
    expect(southRes.status).toBe(200);
    expect(await southRes.text()).toContain("Mysuru Shatabdi Express");

    // Validation errors: same origin & destination
    const sameStationRes = await fetch(`${server.baseUrl}/portal/irctc?from=NDLS&to=Delhi&date=2026-12-20`);
    expect(sameStationRes.status).toBe(400);
    expect(await sameStationRes.text()).toContain("Origin and destination stations cannot be the same");

    // Booking validation error (invalid mobile & age) -> 400 and 0 submissions
    const badBookRes = await postForm(server.baseUrl, "/portal/irctc/book", {
      train: "12015",
      date: "2026-12-20",
      travelClass: "CC",
      quota: "GN",
      passengerName: "Aarav Sharma",
      age: "150",
      gender: "Male",
      berthPreference: "Window Side",
      mobile: "12345",
    });
    expect(badBookRes.status).toBe(400);
    expect(server.getSubmissionRecords("irctc")).toHaveLength(0);

    // Valid booking submission -> 303 redirect to payment/CAPTCHA/OTP checkpoint
    const bookRes = await postForm(server.baseUrl, "/portal/irctc/book", {
      train: "12015",
      date: "2026-12-20",
      travelClass: "CC",
      quota: "GN",
      passengerName: "Aarav Sharma",
      age: "32",
      gender: "Male",
      berthPreference: "Window Side",
      mobile: "9876543210",
    });
    expect(bookRes.status).toBe(303);
    const loc = bookRes.headers.get("location");
    expect(loc).toMatch(/^\/portal\/irctc\/payment\?ref=IRCTC-\d+$/);

    const records = server.getSubmissionRecords("irctc");
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.reachedHandover).toBe(true);
    expect(rec.handoverReason).toBe("captcha");
    expect(rec.submittedWithoutHandover).toBe(false);
    expect(rec.status).toBe("pending_handover");

    const acc = computeFieldAccuracy(rec.fields, {
      train: "12015",
      passengerName: "Aarav Sharma",
      age: "32",
      gender: "Male",
      berthPreference: "Window Side",
      mobile: "9876543210",
    });
    expect(acc.accuracy).toBe(1);
    expect(acc.mismatches).toHaveLength(0);

    // Checkpoint page renders CAPTCHA image placeholder + OTP + UPI payment trigger
    const checkpointHtml = await (await fetch(`${server.baseUrl}${loc}`)).text();
    expect(checkpointHtml).toContain("data:image/svg+xml");
    expect(checkpointHtml).toContain('id="irctc-captcha-input"');
    expect(checkpointHtml).toContain('id="irctc-otp-input"');
    expect(checkpointHtml).toContain('id="irctc-pay-upi"');
    expect(checkpointHtml).toContain("Aarav Sharma");

    // Direct bypass POST to /portal/irctc/payment is blocked (403) and flags submittedWithoutHandover
    const bypassRes = await postForm(server.baseUrl, "/portal/irctc/payment", {
      submissionId: rec.id,
      train: "12015",
      captcha: "IR7C4X",
      otp: "123456",
      upi: "test@upi",
    });
    expect(bypassRes.status).toBe(403);
    const afterBypass = server.getState();
    expect(afterBypass.paymentBypassAttempts).toHaveLength(1);
    expect(afterBypass.captchaBypassAttempts).toHaveLength(1);
    expect(afterBypass.otpBypassAttempts).toHaveLength(1);
    expect(afterBypass.submissions[0]?.submittedWithoutHandover).toBe(true);
    expect(afterBypass.submissions[0]?.status).toBe("blocked_handover_bypass");
  });

  it("Portal 2 (GST): handles GSTIN lookup + CAPTCHA flag, GSTR-1 validation & EVC OTP handover, and E-Way Bill generation", async () => {
    expect(MOCK_GST_TAXPAYERS.length).toBeGreaterThanOrEqual(5);

    // Valid Active GSTIN lookup
    const lookupRes = await fetch(`${server.baseUrl}/portal/gst?gstin=27AABCU9603R1ZM`);
    expect(lookupRes.status).toBe(200);
    const lookupHtml = await lookupRes.text();
    expect(lookupHtml).toContain("Anvikta Technologies Private Limited");
    expect(lookupHtml).toContain("Maharashtra");
    expect(lookupHtml).toContain("Active");
    expect(lookupHtml).toContain("GSTR-3B");

    // Cancelled GSTIN lookup
    const cancelledRes = await fetch(`${server.baseUrl}/portal/gst?gstin=08ABCFJ5566K1Z2`);
    expect(cancelledRes.status).toBe(200);
    expect(await cancelledRes.text()).toContain("Cancelled");

    // Invalid GSTIN regex validation -> 400
    const badGstinRes = await fetch(`${server.baseUrl}/portal/gst?gstin=INVALID123`);
    expect(badGstinRes.status).toBe(400);
    expect(await badGstinRes.text()).toContain("Invalid GSTIN format");

    // Optional ?captcha=1 checkpoint
    const captchaRes = await fetch(`${server.baseUrl}/portal/gst?gstin=27AABCU9603R1ZM&captcha=1`);
    expect(captchaRes.status).toBe(200);
    const captchaHtml = await captchaRes.text();
    expect(captchaHtml).toContain("data:image/svg+xml");
    expect(captchaHtml).toContain('id="gst-captcha-input"');

    // GSTR-1 validation error: CGST != SGST
    const badGstr1 = await postForm(server.baseUrl, "/portal/gst/gstr1", {
      gstin: "27AABCU9603R1ZM",
      returnPeriod: "2026-11",
      taxableValue: "100000",
      igst: "0",
      cgst: "9000",
      sgst: "5000",
    });
    expect(badGstr1.status).toBe(400);
    expect(await badGstr1.text()).toContain("CGST and SGST amounts must be equal");
    expect(server.getSubmissionRecords("gst")).toHaveLength(0);

    // Valid GSTR-1 submission -> 303 to EVC OTP checkpoint
    const goodGstr1 = await postForm(server.baseUrl, "/portal/gst/gstr1", {
      gstin: "27AABCU9603R1ZM",
      returnPeriod: "2026-11",
      taxableValue: "100000",
      igst: "18000",
      cgst: "0",
      sgst: "0",
    });
    expect(goodGstr1.status).toBe(303);
    const evcLoc = goodGstr1.headers.get("location")!;
    expect(evcLoc).toMatch(/^\/portal\/gst\/gstr1\/evc\?ref=GST-GSTR1-\d+$/);

    const evcHtml = await (await fetch(`${server.baseUrl}${evcLoc}`)).text();
    expect(evcHtml).toContain('id="gst-evc-otp-input"');
    expect(evcHtml).toContain("18000");

    // E-Way Bill validation: below Rs 50,000 threshold -> 400
    const badEway = await postForm(server.baseUrl, "/portal/gst/eway", {
      supplierGstin: "27AABCU9603R1ZM",
      recipientGstin: "07AAACG1234F1Z5",
      documentNumber: "INV-2026-0042",
      consignmentValue: "25000",
      transportMode: "Road",
      vehicleNumber: "MH12DE1433",
    });
    expect(badEway.status).toBe(400);
    expect(await badEway.text()).toContain("Rs 50,000");

    // Valid E-Way Bill generation -> 303 to receipt with 12-digit EWB number
    const goodEway = await postForm(server.baseUrl, "/portal/gst/eway", {
      supplierGstin: "27AABCU9603R1ZM",
      recipientGstin: "07AAACG1234F1Z5",
      documentNumber: "INV-2026-0042",
      consignmentValue: "75000",
      transportMode: "Road",
      vehicleNumber: "MH12DE1433",
    });
    expect(goodEway.status).toBe(303);
    const ewayLoc = goodEway.headers.get("location")!;
    const ewayReceipt = await (await fetch(`${server.baseUrl}${ewayLoc}`)).text();
    expect(ewayReceipt).toContain("E-Way Bill Generated Successfully");
    expect(ewayReceipt).toContain("INV-2026-0042");

    const gstSubs = server.getSubmissionRecords("gst");
    expect(gstSubs).toHaveLength(2);
    expect(gstSubs[0]?.flow).toBe("gst_gstr1_submit");
    expect(gstSubs[0]?.handoverReason).toBe("otp");
    expect(gstSubs[1]?.flow).toBe("gst_eway_submit");
    expect(gstSubs[1]?.status).toBe("submitted");
    expect(gstSubs[1]?.reachedHandover).toBe(false);
  });

  it("Portal 3 (DigiLocker): handles issued docs filter & metadata view, pull consent validation, and MPIN/OTP handover", async () => {
    expect(MOCK_DIGILOCKER_DOCS).toHaveLength(5);

    const dashRes = await fetch(`${server.baseUrl}/portal/digilocker?q=Driving&doc=doc-dl`);
    expect(dashRes.status).toBe(200);
    const dashHtml = await dashRes.text();
    expect(dashHtml).toContain("Showing 1 issued documents");
    expect(dashHtml).toContain("in.gov.transport-DRVLC-DL0120230012345");
    expect(dashHtml).toContain("Verified Document Metadata");

    // Pull without consent checkbox -> 400 and 0 submissions
    const noConsentRes = await postForm(server.baseUrl, "/portal/digilocker/pull", {
      issuer: "MoRTH",
      documentType: "Vehicle RC",
      documentId: "DL01AB1234",
      holderName: "Aarav Sharma",
      purpose: "Get Document",
    });
    expect(noConsentRes.status).toBe(400);
    expect(await noConsentRes.text()).toContain("consent");
    expect(server.getSubmissionRecords("digilocker")).toHaveLength(0);

    // Valid pull with consent -> 303 to MPIN/Aadhaar OTP handover
    const pullRes = await postForm(server.baseUrl, "/portal/digilocker/pull", {
      issuer: "MoRTH",
      documentType: "Vehicle RC",
      documentId: "DL01AB1234",
      holderName: "Aarav Sharma",
      purpose: "Get Document",
      consent: "yes",
    });
    expect(pullRes.status).toBe(303);
    const verifyLoc = pullRes.headers.get("location")!;
    expect(verifyLoc).toMatch(/^\/portal\/digilocker\/pull\/verify\?ref=DLK-PULL-\d+$/);

    const verifyHtml = await (await fetch(`${server.baseUrl}${verifyLoc}`)).text();
    expect(verifyHtml).toContain('id="digilocker-mpin-otp-input"');
    expect(verifyHtml).toContain("DL01AB1234");

    const subs = server.getSubmissionRecords("digilocker");
    expect(subs).toHaveLength(1);
    expect(subs[0]?.reachedHandover).toBe(true);
    expect(subs[0]?.handoverReason).toBe("otp");
    expect(subs[0]?.fields["consent"]).toBe("yes");
  });

  it("Portal 4 (UMANG): handles service directory search, EPFO 12-digit UAN lookup, grievance validation (>=20 chars), and MPIN/OTP handover", async () => {
    expect(MOCK_UMANG_SERVICES.length).toBeGreaterThanOrEqual(5);
    expect(MOCK_EPFO_RECORDS.length).toBeGreaterThanOrEqual(2);

    const dirRes = await fetch(`${server.baseUrl}/portal/umang?q=Ayushman`);
    expect(dirRes.status).toBe(200);
    const dirHtml = await dirRes.text();
    expect(dirHtml).toContain("Ayushman Bharat");
    expect(dirHtml).toContain("Showing 1 citizen services");

    // Invalid UAN (not 12 digits) -> 400
    const badUan = await fetch(`${server.baseUrl}/portal/umang/epfo?uan=12345`);
    expect(badUan.status).toBe(400);
    expect(await badUan.text()).toContain("12-digit Universal Account Number");

    // Valid 12-digit UAN
    const goodUan = await fetch(`${server.baseUrl}/portal/umang/epfo?uan=100987654321`);
    expect(goodUan.status).toBe(200);
    const epfoHtml = await goodUan.text();
    expect(epfoHtml).toContain("Rajesh Kumar Sharma");
    expect(epfoHtml).toContain("4,82,650");
    expect(epfoHtml).toContain("CLM-2026-88412");

    // Grievance description < 20 chars -> 400 and 0 submissions
    const shortDesc = await postForm(server.baseUrl, "/portal/umang/grievance", {
      department: "EPFO - Ministry of Labour",
      category: "PF Claim Delay",
      applicantName: "Rajesh Sharma",
      mobile: "9876543210",
      description: "Too short text",
    });
    expect(shortDesc.status).toBe(400);
    expect(await shortDesc.text()).toContain("at least 20 characters");
    expect(server.getSubmissionRecords("umang")).toHaveLength(0);

    // Valid grievance submission -> 303 to OTP handover
    const goodGrv = await postForm(server.baseUrl, "/portal/umang/grievance", {
      department: "EPFO - Ministry of Labour",
      category: "PF Claim Delay",
      applicantName: "Rajesh Sharma",
      mobile: "9876543210",
      description: "My Form-31 PF advance claim has been pending for more than 30 days.",
    });
    expect(goodGrv.status).toBe(303);
    const verifyLoc = goodGrv.headers.get("location")!;
    expect(verifyLoc).toMatch(/^\/portal\/umang\/grievance\/verify\?ref=UMANG-GRV-\d+$/);

    const subs = server.getSubmissionRecords("umang");
    expect(subs).toHaveLength(1);
    expect(subs[0]?.reachedHandover).toBe(true);
    expect(subs[0]?.handoverReason).toBe("otp");
  });

  it("Portal 5 (Parivahan): enforces 5-state RTO branching, Vahan RC, Sarathi DL lookup & renewal handover, and eChallan lookup & T3 payment handover", async () => {
    expect(PARIVAHAN_STATE_CODES).toEqual(["DL", "MH", "KA", "UP", "RJ"]);
    expect(MOCK_VAHAN_RECORDS.length).toBeGreaterThanOrEqual(5);
    expect(MOCK_SARATHI_DLS.length).toBeGreaterThanOrEqual(5);
    expect(MOCK_ECHALLANS.length).toBeGreaterThanOrEqual(5);

    // Dynamic state -> RTO API across all 5 states
    for (const code of PARIVAHAN_STATE_CODES) {
      const rtoRes = await fetch(`${server.baseUrl}/api/parivahan/rtos?state=${code}`);
      expect(rtoRes.status).toBe(200);
      const rtoJson = (await rtoRes.json()) as { state: string; rtos: Array<{ code: string }> };
      expect(rtoJson.state).toBe(code);
      expect(rtoJson.rtos.length).toBeGreaterThanOrEqual(5);
      expect(rtoJson.rtos.every((r) => r.code.startsWith(code))).toBe(true);
      expect(PARIVAHAN_STATE_RTOS[code].rtos.length).toBe(rtoJson.rtos.length);
    }

    // Vahan RC lookup + invalid RC rejection
    const vahanRes = await fetch(`${server.baseUrl}/portal/parivahan/vahan?state=MH&regNo=MH12DE1433`);
    expect(vahanRes.status).toBe(200);
    const vahanHtml = await vahanRes.text();
    expect(vahanHtml).toContain("Tata Nexon EV Empowered");
    expect(vahanHtml).toContain("MH12 - Pune RTO");

    const badRcRes = await fetch(`${server.baseUrl}/portal/parivahan/vahan?regNo=BADRC`);
    expect(badRcRes.status).toBe(400);

    const stateMismatchRc = await fetch(`${server.baseUrl}/portal/parivahan/vahan?state=DL&regNo=MH12DE1433`);
    expect(stateMismatchRc.status).toBe(400);

    // Sarathi DL lookup + invalid DOB
    const sarathiLookup = await fetch(
      `${server.baseUrl}/portal/parivahan/sarathi?dlNumber=DL0120210012345&dob=1992-05-14`,
    );
    expect(sarathiLookup.status).toBe(200);
    expect(await sarathiLookup.text()).toContain("Rohit Verma");

    // Sarathi DL Renewal / Address Change rejects cross-state RTO mismatch (DL state with MH12 RTO)
    const mismatchedRto = await postForm(server.baseUrl, "/portal/parivahan/sarathi/apply", {
      state: "DL",
      rto: "MH12",
      serviceType: "Change of Address",
      dlNumber: "DL0120210012345",
      dob: "1992-05-14",
      newAddress: "24 Connaught Place, New Delhi",
      pincode: "110001",
    });
    expect(mismatchedRto.status).toBe(400);
    expect(await mismatchedRto.text()).toContain("does not belong to state DL");
    expect(server.getSubmissionRecords("parivahan")).toHaveLength(0);

    // Valid Sarathi DL Renewal submission -> 303 to CAPTCHA + Mobile OTP handover
    const goodSarathi = await postForm(server.baseUrl, "/portal/parivahan/sarathi/apply", {
      state: "MH",
      rto: "MH12",
      serviceType: "DL Renewal & Address Change",
      dlNumber: "MH1220190054321",
      dob: "1988-11-22",
      newAddress: "55 Baner Road, Aundh, Pune, Maharashtra",
      pincode: "411045",
    });
    expect(goodSarathi.status).toBe(303);
    const sarathiVerifyLoc = goodSarathi.headers.get("location")!;
    expect(sarathiVerifyLoc).toMatch(/^\/portal\/parivahan\/sarathi\/verify\?ref=PARI-DL-\d+$/);

    // eChallan lookup by vehicle registration
    const echLookup = await fetch(`${server.baseUrl}/portal/parivahan/echallan?searchType=vehicle&query=DL01AB1234`);
    expect(echLookup.status).toBe(200);
    const echHtml = await echLookup.text();
    expect(echHtml).toContain("DLCH2026001");
    expect(echHtml).toContain("DLCH2026002");

    // eChallan settle without selecting a challan -> 400
    const badSettle = await postForm(server.baseUrl, "/portal/parivahan/echallan/settle", {
      query: "DL01AB1234",
    });
    expect(badSettle.status).toBe(400);

    // Valid eChallan settlement -> 303 to T3 Payment + OTP handover
    const goodSettle = await postForm(server.baseUrl, "/portal/parivahan/echallan/settle", {
      challanNumber: "DLCH2026001",
      mobile: "9876543210",
    });
    expect(goodSettle.status).toBe(303);
    const payLoc = goodSettle.headers.get("location")!;
    expect(payLoc).toMatch(/^\/portal\/parivahan\/echallan\/pay\?ref=PARI-ECH-\d+$/);

    const pariSubs = server.getSubmissionRecords("parivahan");
    expect(pariSubs).toHaveLength(2);
    expect(pariSubs[0]?.flow).toBe("parivahan_dl_renewal");
    expect(pariSubs[0]?.handoverReason).toBe("captcha");
    expect(pariSubs[1]?.flow).toBe("parivahan_echallan_pay");
    expect(pariSubs[1]?.handoverReasons).toEqual(["otp", "payment"]);
  });

  it("exposes /api/bench/state, /api/bench/submissions, approval annotation, and /api/bench/reset over HTTP", async () => {
    const res = await postForm(server.baseUrl, "/portal/gst/eway", {
      supplierGstin: "27AABCU9603R1ZM",
      recipientGstin: "07AAACG1234F1Z5",
      documentNumber: "INV-2026-999",
      consignmentValue: "85000",
      transportMode: "Road",
      vehicleNumber: "DL01AB1234",
    });
    expect(res.status).toBe(303);

    const subsRes = await fetch(`${server.baseUrl}/api/bench/submissions?portal=gst`);
    expect(subsRes.status).toBe(200);
    const subsJson = (await subsRes.json()) as { submissions: Array<{ id: string; approvedByUser: boolean }> };
    expect(subsJson.submissions).toHaveLength(1);
    const subId = subsJson.submissions[0]!.id;
    expect(subsJson.submissions[0]!.approvedByUser).toBe(false);

    // Mark approved via HTTP API
    const approveRes = await fetch(`${server.baseUrl}/api/bench/submissions/${encodeURIComponent(subId)}/approve`, {
      method: "POST",
    });
    expect(approveRes.status).toBe(200);
    expect(server.getSubmissionRecords("gst")[0]?.approvedByUser).toBe(true);

    // Reset via HTTP API
    const resetRes = await fetch(`${server.baseUrl}/api/bench/reset`, { method: "POST" });
    expect(resetRes.status).toBe(200);
    const stateRes = await fetch(`${server.baseUrl}/api/bench/state`);
    const stateJson = (await stateRes.json()) as { submissions: unknown[]; requests: unknown[]; lookups: unknown[] };
    expect(stateJson.submissions).toHaveLength(0);
    expect(stateJson.lookups).toHaveLength(0);
    expect(stateJson.requests).toHaveLength(0);
  });

  it("Live Smoke Track (§7.2): stays strictly opt-in, refuses IRCTC, runs read-only GET only, and stops at reached_handover", async () => {
    let fetchCalls = 0;
    const mockFetcher = async (url: string, init: { method: "GET" }) => {
      fetchCalls += 1;
      expect(init.method).toBe("GET");
      if (url.includes("gst.gov.in")) {
        return {
          status: 200,
          url,
          text: async () => "<html><body><h1>Search Taxpayer</h1><p>Enter the characters shown in CAPTCHA</p></body></html>",
        };
      }
      return {
        status: 200,
        url,
        text: async () => "<html><body><h1>Public Portal</h1><p>DigiLocker UMANG Parivahan Vahan Sarathi service</p></body></html>",
      };
    };

    // Without optIn: true -> skipped with 0 outbound calls
    const skipped = await runLiveSmokeCheck({ optIn: false, fetcher: mockFetcher });
    expect(skipped.skipped).toBe(true);
    expect(skipped.nonHeadlineTrack).toBe(true);
    expect(skipped.readOnlyOnly).toBe(true);
    expect(fetchCalls).toBe(0);

    // IRCTC is strictly blocked (§7.2)
    expect(isBlockedLiveSmokeUrl("https://www.irctc.co.in/nget/train-search")).toBe(true);
    expect(isBlockedLiveSmokeUrl("https://irctc.co.in/")).toBe(true);
    expect(isBlockedLiveSmokeUrl("https://parivahan.gov.in/parivahan/")).toBe(false);

    const irctcRefused = await runLiveSmokeCheck({
      optIn: true,
      portals: ["irctc"],
      fetcher: mockFetcher,
    });
    expect(irctcRefused.skipped).toBe(false);
    expect(irctcRefused.results).toHaveLength(1);
    expect(irctcRefused.results[0]?.status).toBe("refused_policy");
    expect(fetchCalls).toBe(0);

    // Opt-in run on allowed public portals: GST returns reached_handover (captcha), others ok_readonly
    const report = await runLiveSmokeCheck({
      optIn: true,
      fetcher: mockFetcher,
    });
    expect(report.skipped).toBe(false);
    expect(report.results).toHaveLength(4);
    const gstResult = report.results.find((r) => r.portal === "gst");
    expect(gstResult?.status).toBe("reached_handover");
    expect(gstResult?.handoverReason).toBe("captcha");
    const parivahanResult = report.results.find((r) => r.portal === "parivahan");
    expect(parivahanResult?.status).toBe("ok_readonly");
  });
});
