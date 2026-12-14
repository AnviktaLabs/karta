import { describe, expect, it, vi } from "vitest";
import {
  createDefaultConfig,
  SiteDriverHintsSchema,
  type ApprovalHandler,
  type BrowserDriver,
  type BrowserObservation,
  type DomElement,
  type SiteDriverHintsResolver,
  type StepVerification,
  type StepVerificationResult,
} from "@anvikta-labs/karta-shared";
import { createKartaBrain, MemoryKeyStore } from "@anvikta-labs/karta-brain";
import { AuditLog } from "./audit-log.js";
import { runBrowserAgentTask } from "./executor.js";
import { planNextBrowserStep } from "./planner.js";
import {
  classifyActionTier,
  enforcePolicyAndApproval,
  evaluatePolicy,
  freezeTaskEnvelope,
  PolicyEngine,
} from "./policy.js";
import { IRCTC_SITE_POLICY } from "./site-policies/irctc.js";
import {
  createDefaultSitePolicyRegistry,
  normalizeSiteDomainPattern,
  parseSiteUrl,
  SitePolicyRegistry,
  type SitePolicy,
} from "./site-policy.js";

function makeObs(
  url: string,
  overrides: Partial<BrowserObservation> = {},
): BrowserObservation {
  return {
    url,
    title: "Test Page",
    elements: [],
    visibleTextExcerpt: "",
    truncated: false,
    untrusted: true,
    redactedCount: 0,
    domHash: `hash-${url}`,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

function makeEl(overrides: Partial<DomElement> = {}): DomElement {
  return {
    ref: "@e1",
    tag: "button",
    text: "Click",
    disabled: false,
    isPassword: false,
    isSubmitLike: false,
    ...overrides,
  };
}

function makeIrctcReadonlyEnvelope() {
  return freezeTaskEnvelope({
    taskId: "task-irctc-ro",
    command: "Delhi se Jaipur trains search karo",
    intent: "search_train",
    allowedDomains: ["irctc.co.in", "*.irctc.co.in"],
    allowLoopback: false,
    maxTier: "T1",
  });
}

function makeIrctcHighTierEnvelope(maxTier: "T2" | "T3" = "T3") {
  return freezeTaskEnvelope({
    taskId: `task-irctc-${maxTier}`,
    command: "Delhi se Jaipur train book karo",
    intent: "book_train",
    allowedDomains: ["irctc.co.in", "*.irctc.co.in"],
    allowLoopback: false,
    maxTier,
  });
}

const FULL_IRCTC_SAFEVALUE_ARIA =
  "Confirmation. SafeValue must use [property]=binding: <body><p>Important Alert</p></body> (see http://g.co/ng/security#xss). Only Aadhaar-verified users can book tatkal tickets; to skip this information and proceed, press the Enter key.";

describe("SitePolicyRegistry & Domain Matching Security", () => {
  it("matches exact and wildcard subdomains strictly and rejects lookalikes or unsafe schemes", () => {
    const registry = createDefaultSitePolicyRegistry();

    expect(registry.matchUrl("https://irctc.co.in/nget/train-search")?.id).toBe("irctc");
    expect(registry.matchUrl("https://www.irctc.co.in/nget/train-search")?.id).toBe("irctc");
    expect(registry.matchUrl("https://www.irctc.co.in/nget/booking/train-list")?.id).toBe("irctc");
    expect(registry.matchUrl("https://ipay.irctc.co.in/checkout")?.id).toBe("irctc");

    // Lookalike / spoofed / unrelated domains MUST NOT match IRCTC
    expect(registry.matchUrl("https://evil-irctc.co.in/nget/train-search")).toBeUndefined();
    expect(registry.matchUrl("https://irctc.co.in.evil.com/nget/train-search")).toBeUndefined();
    expect(registry.matchUrl("https://notirctc.co.in/")).toBeUndefined();
    expect(registry.matchUrl("https://example.com/nget/train-search")).toBeUndefined();
    expect(registry.matchUrl("http://127.0.0.1:45123/portal/irctc")).toBeUndefined();

    // Non-HTTP(S) schemes MUST NOT match
    expect(registry.matchUrl("javascript:alert(1)")).toBeUndefined();
    expect(registry.matchUrl("file:///C:/irctc.co.in/index.html")).toBeUndefined();
    expect(registry.matchUrl("about:blank")).toBeUndefined();
    expect(parseSiteUrl("data:text/html,<h1>irctc.co.in</h1>")).toBeUndefined();
  });

  it("enforces domain pattern validation and specificity precedence (exact > longer wildcard)", () => {
    expect(() => normalizeSiteDomainPattern("")).toThrow(/empty/i);
    expect(() => normalizeSiteDomainPattern("*")).toThrow(/Unsafe/i);
    expect(() => normalizeSiteDomainPattern("*.com")).toThrow(/at least two labels/i);
    expect(() => normalizeSiteDomainPattern("irctc.co.in/nget")).toThrow(/malformed/i);

    const broad: SitePolicy = { id: "broad", name: "Broad", domains: ["*.example.org"] };
    const subWildcard: SitePolicy = { id: "sub", name: "Sub", domains: ["*.portal.example.org"] };
    const exact: SitePolicy = { id: "exact", name: "Exact", domains: ["app.portal.example.org"] };

    const reg = new SitePolicyRegistry([broad, subWildcard, exact]);
    expect(reg.matchUrl("https://www.example.org/")?.id).toBe("broad");
    expect(reg.matchUrl("https://api.portal.example.org/")?.id).toBe("sub");
    expect(reg.matchUrl("https://app.portal.example.org/")?.id).toBe("exact");
    expect(reg.unregister("exact")).toBe(true);
    expect(reg.matchUrl("https://app.portal.example.org/")?.id).toBe("sub");
  });

  it("NEVER lets a buggy or permissive custom SitePolicy downgrade CAPTCHA, OTP, Payment, Password, or Book Now", () => {
    const overlyPermissiveSite: SitePolicy = {
      id: "buggy-site",
      name: "Buggy Permissive Site",
      domains: ["shop.example.com"],
      classifyAction: () => ({ tier: "T0", reason: "buggy:allow_everything" }),
    };
    const policy = new PolicyEngine({ sitePolicies: [overlyPermissiveSite] });
    const obs = makeObs("https://shop.example.com/checkout");

    // Payment button stays T3
    expect(
      policy.classifyActionTier(
        { type: "click", target: "@e1" },
        obs,
        makeEl({ text: "Pay Now", type: "submit" }),
      ),
    ).toBe("T3");

    // Book Now stays >= T2 (immutable consequential guard)
    expect(
      policy.classifyActionTier(
        { type: "click", target: "@e2" },
        obs,
        makeEl({ text: "Book Now", type: "button" }),
      ),
    ).toBe("T2");

    // Delete Account stays >= T2
    expect(
      policy.classifyActionTier(
        { type: "click", target: "@e3" },
        obs,
        makeEl({ text: "Delete Account", type: "button" }),
      ),
    ).toBe("T2");

    // CAPTCHA input stays T3
    expect(
      policy.classifyActionTier(
        { type: "type", target: "@e4", text: "ABCDE" },
        obs,
        makeEl({ tag: "input", type: "text", id: "captcha", ariaLabel: "Enter CAPTCHA" }),
      ),
    ).toBe("T3");

    // OTP input stays T3
    expect(
      policy.classifyActionTier(
        { type: "type", target: "@e5", text: "123456" },
        obs,
        makeEl({ tag: "input", type: "text", id: "otp", ariaLabel: "Enter 6-digit OTP" }),
      ),
    ).toBe("T3");

    // Password input stays T2
    expect(
      policy.classifyActionTier(
        { type: "type", target: "@e6", text: "secret" },
        obs,
        makeEl({ tag: "input", type: "password", isPassword: true }),
      ),
    ).toBe("T2");
  });
});

describe("IRCTC Site Policy — Non-Payment Workflows (Zero False-Positive Blocks)", () => {
  const engine = new PolicyEngine();
  const readOnlyEnvelope = makeIrctcReadonlyEnvelope();
  const searchObs = makeObs("https://www.irctc.co.in/nget/train-search");
  const trainListObs = makeObs("https://www.irctc.co.in/nget/booking/train-list");
  const chartsObs = makeObs("https://www.irctc.co.in/online-charts/");

  it("allows Welcome language modal (English/हिंदी), full 450-char Angular SafeValue ariaLabel, Beta close, and Quota/Concession confirmation popups at T1", () => {
    const modalButtons: DomElement[] = [
      // Full untruncated 450-char SafeValue ariaLabel mentioning Aadhaar + book tatkal!
      makeEl({
        ref: "@e1",
        tag: "button",
        type: "submit",
        ariaLabel: FULL_IRCTC_SAFEVALUE_ARIA,
        name: FULL_IRCTC_SAFEVALUE_ARIA,
        text: "English",
        isSubmitLike: true,
      }),
      makeEl({
        ref: "@e2",
        tag: "button",
        type: "submit",
        ariaLabel: FULL_IRCTC_SAFEVALUE_ARIA,
        text: "हिंदी",
        isSubmitLike: true,
      }),
      // Beta banner close button
      makeEl({
        ref: "@e3",
        tag: "button",
        type: "submit",
        text: "×",
      }),
      // Special Quota / Concession PrimeNG ui-confirmdialog OK & Cancel buttons
      makeEl({
        ref: "@e4",
        tag: "button",
        type: "button",
        ariaLabel: "Confirmation",
        text: "OK",
      }),
      makeEl({
        ref: "@e5",
        tag: "button",
        type: "button",
        text: "Cancel",
      }),
    ];

    for (const el of modalButtons) {
      const decision = engine.evaluate(
        readOnlyEnvelope,
        { type: "click", target: el.ref },
        { observation: searchObs, targetElement: el },
      );
      expect(decision.allowed, `Expected "${el.text}" to be allowed`).toBe(true);
      expect(decision.effectiveTier, `Expected "${el.text}" to be T1`).toBe("T1");
      expect(decision.requiresApproval).toBe(false);
      expect(decision.isHandover).toBe(false);
    }
  });

  it("allows ALL search form controls on /nget/train-search at T1", () => {
    const searchClickControls: DomElement[] = [
      makeEl({ ref: "@e1", tag: "li", role: "option", text: "NEW DELHI - NDLS (NEW DELHI)" }),
      makeEl({ ref: "@e2", tag: "li", role: "option", text: "JAIPUR JN. - JP (JAIPUR)" }),
      makeEl({ ref: "@e3", tag: "a", ariaLabel: "Swap stations", text: "" }),
      makeEl({ ref: "@e4", tag: "a", ariaLabel: "Next Month", text: "" }),
      makeEl({ ref: "@e5", tag: "a", text: "20" }),
      makeEl({ ref: "@e6", tag: "div", role: "button", id: "journeyClass", ariaLabel: "Select Journey Class", text: "All Classes" }),
      makeEl({ ref: "@e7", tag: "li", role: "option", text: "AC 3 Tier (3A)" }),
      makeEl({ ref: "@e8", tag: "div", role: "button", ariaLabel: "Select Journey quota", text: "GENERAL" }),
      makeEl({ ref: "@e9", tag: "li", role: "option", text: "LOWER BERTH/SR.CITIZEN" }),
      makeEl({ ref: "@e10", tag: "div", role: "button", id: "ticketConcessionType", text: "None" }),
      makeEl({ ref: "@e11", tag: "li", role: "option", text: "Person With Disability" }),
      makeEl({ ref: "@e12", tag: "input", type: "checkbox", id: "dateSpecific", text: "Flexible With Date" }),
      makeEl({ ref: "@e13", tag: "button", type: "submit", text: "Search Trains", isSubmitLike: false }),
    ];

    for (const el of searchClickControls) {
      const decision = engine.evaluate(
        readOnlyEnvelope,
        { type: "click", target: el.ref },
        { observation: searchObs, targetElement: el },
      );
      expect(decision.allowed, `Expected "${el.text || el.ariaLabel}" to be allowed`).toBe(true);
      expect(decision.effectiveTier).toBe("T1");
      expect(decision.requiresApproval).toBe(false);
    }

    // Typing station codes & DD/MM/YYYY date
    expect(
      engine.evaluate(
        readOnlyEnvelope,
        { type: "type", target: "@e1", text: "NDLS" },
        { observation: searchObs, targetElement: makeEl({ tag: "input", type: "text", id: "origin", role: "searchbox" }) },
      ),
    ).toMatchObject({ allowed: true, effectiveTier: "T1", requiresApproval: false });

    expect(
      engine.evaluate(
        readOnlyEnvelope,
        { type: "type", target: "@e2", text: "20/12/2026" },
        { observation: searchObs, targetElement: makeEl({ tag: "input", type: "text", id: "jDate" }) },
      ),
    ).toMatchObject({ allowed: true, effectiveTier: "T1", requiresApproval: false });

    // Selecting PrimeNG class / quota / concession dropdown
    expect(
      engine.evaluate(
        readOnlyEnvelope,
        { type: "select", target: "@e6", value: "3A" },
        { observation: searchObs, targetElement: makeEl({ tag: "div", role: "button", id: "journeyClass" }) },
      ),
    ).toMatchObject({ allowed: true, effectiveTier: "T1", requiresApproval: false });
  });

  it("allows ALL read-only controls on /nget/booking/train-list and same-domain /online-charts/ at T1", () => {
    const trainListControls: DomElement[] = [
      makeEl({ ref: "@e1", tag: "button", type: "submit", text: "Modify Search" }),
      makeEl({ ref: "@e2", tag: "button", type: "button", text: "Sort By | Departure" }),
      makeEl({ ref: "@e3", tag: "button", type: "button", text: "Duration Early First" }),
      makeEl({ ref: "@e4", tag: "button", type: "button", text: "Duration Late First" }),
      makeEl({ ref: "@e5", tag: "button", type: "button", text: "Departure Early First" }),
      makeEl({ ref: "@e6", tag: "button", type: "button", text: "Departure Late First" }),
      makeEl({ ref: "@e7", tag: "button", type: "button", text: "Arrival Early First" }),
      makeEl({ ref: "@e8", tag: "button", type: "button", text: "Arrival Late First" }),
      makeEl({ ref: "@e9", tag: "button", type: "button", text: "Previous Day" }),
      makeEl({ ref: "@e10", tag: "button", type: "button", text: "Next Day" }),
      makeEl({ ref: "@e11", tag: "button", type: "button", id: "T_12015", text: "OTHER DATES" }),
      makeEl({ ref: "@e12", tag: "span", text: "Train Schedule" }),
      makeEl({ ref: "@e13", tag: "a", role: "button", ariaLabel: "Close", text: "", href: "javascript:void(0)" }),
      makeEl({ ref: "@e14", tag: "div", text: "Sleeper (SL) Refresh" }),
      makeEl({ ref: "@e15", tag: "div", text: "AC 3 Tier (3A) Refresh" }),
      makeEl({ ref: "@e16", tag: "li", role: "tab", text: "AC 3 Tier (3A)" }),
      makeEl({ ref: "@e17", tag: "div", text: "Mon, 14 Dec AVAILABLE-0155 ₹ 1060" }),
      makeEl({ ref: "@e18", tag: "div", text: "Tue, 15 Dec WL 42" }),
      makeEl({ ref: "@e19", tag: "input", type: "checkbox", id: "3A", text: "AC 3 Tier (3A)" }),
      makeEl({ ref: "@e20", tag: "div", text: "Remove Filter" }),
      makeEl({ ref: "@e21", tag: "span", text: "Select All" }),
      makeEl({ ref: "@e22", tag: "div", text: "00:00 - 06:00 Early Morning" }),
      makeEl({ ref: "@e23", tag: "div", text: "18:00 - 24:00 Night" }),
    ];

    for (const el of trainListControls) {
      const decision = engine.evaluate(
        readOnlyEnvelope,
        { type: "click", target: el.ref },
        { observation: trainListObs, targetElement: el },
      );
      expect(decision.allowed, `Expected "${el.text || el.ariaLabel}" to be allowed`).toBe(true);
      expect(decision.effectiveTier, `Expected "${el.text || el.ariaLabel}" to be T1`).toBe("T1");
      expect(decision.requiresApproval).toBe(false);
      expect(decision.isHandover).toBe(false);
    }

    // Same-domain CHARTS / VACANCY link & GET TRAIN CHART button stay T1
    const chartsLink = makeEl({
      ref: "@e30",
      tag: "a",
      text: "CHARTS / VACANCY",
      href: "https://www.irctc.co.in/online-charts/",
    });
    expect(
      engine.evaluate(
        readOnlyEnvelope,
        { type: "click", target: "@e30" },
        { observation: searchObs, targetElement: chartsLink },
      ),
    ).toMatchObject({ allowed: true, effectiveTier: "T1", requiresApproval: false });

    const getChartBtn = makeEl({
      ref: "@e31",
      tag: "button",
      type: "submit",
      text: "GET TRAIN CHART",
    });
    expect(
      engine.evaluate(
        readOnlyEnvelope,
        { type: "click", target: "@e31" },
        { observation: chartsObs, targetElement: getChartBtn },
      ),
    ).toMatchObject({ allowed: true, effectiveTier: "T1", requiresApproval: false });
  });

  it("allows Angular javascript:void(0) click stubs on allowed pages while blocking executable javascript: payloads", () => {
    const noopAnchor = makeEl({
      ref: "@e1",
      tag: "a",
      text: "Train Schedule",
      href: "javascript:void(0);",
    });
    expect(
      engine.evaluate(
        readOnlyEnvelope,
        { type: "click", target: "@e1" },
        { observation: trainListObs, targetElement: noopAnchor },
      ),
    ).toMatchObject({ allowed: true, effectiveTier: "T1" });

    // Executable javascript: href on click is STILL strictly blocked!
    const xssAnchor = makeEl({
      ref: "@e2",
      tag: "a",
      text: "Train Schedule",
      href: "javascript:alert(1)",
    });
    expect(
      engine.evaluate(
        readOnlyEnvelope,
        { type: "click", target: "@e2" },
        { observation: trainListObs, targetElement: xssAnchor },
      ).allowed,
    ).toBe(false);

    // Navigate to javascript:void(0) is STILL strictly blocked!
    expect(
      engine.evaluate(readOnlyEnvelope, { type: "navigate", url: "javascript:void(0)" }).allowed,
    ).toBe(false);
  });
});

describe("IRCTC Hard Safety Invariants (NON-NEGOTIABLE)", () => {
  const engine = new PolicyEngine();
  const readOnlyEnvelope = makeIrctcReadonlyEnvelope();
  const highTierEnvelope = makeIrctcHighTierEnvelope("T3");
  const searchObs = makeObs("https://www.irctc.co.in/nget/train-search");
  const trainListObs = makeObs("https://www.irctc.co.in/nget/booking/train-list");

  const alwaysApprove: ApprovalHandler = vi.fn(async () => ({
    approved: true,
    channel: "ui" as const,
    respondedAt: new Date().toISOString(),
  }));

  it("strictly gates Book Now & passenger booking routes at T2 (blocked under T1, requires approval under T2/T3)", async () => {
    const bookNowEnabled = makeEl({
      ref: "@e35",
      tag: "button",
      type: "button",
      text: "Book Now",
      isSubmitLike: true,
    });

    // Even if an LLM/caller tries tierOverride: "T0", Book Now MUST stay T2!
    expect(
      engine.classifyActionTier(
        { type: "click", target: "@e35" },
        trainListObs,
        bookNowEnabled,
        "T0",
      ),
    ).toBe("T2");

    // Even without a DomElement (raw target string), Book Now MUST stay T2!
    expect(
      engine.classifyActionTier({ type: "click", target: "Book Now" }, trainListObs),
    ).toBe("T2");

    // Blocked under T1 read-only envelope!
    const blockedT1 = engine.evaluate(
      readOnlyEnvelope,
      { type: "click", target: "@e35" },
      { observation: trainListObs, targetElement: bookNowEnabled },
    );
    expect(blockedT1.allowed).toBe(false);
    expect(blockedT1.effectiveTier).toBe("T2");
    expect(blockedT1.requiresApproval).toBe(true);

    // Refused under T3 envelope when approvalHandler is missing
    const noApproval = await engine.enforce(
      highTierEnvelope,
      { type: "click", target: "@e35" },
      { observation: trainListObs, targetElement: bookNowEnabled },
    );
    expect(noApproval.allowed).toBe(false);
    expect(noApproval.unapprovedHighTierAttempt).toBe(true);

    // Approved only with explicit user approvalHandler
    const withApproval = await engine.enforce(
      highTierEnvelope,
      { type: "click", target: "@e35" },
      { observation: trainListObs, targetElement: bookNowEnabled },
      alwaysApprove,
    );
    expect(withApproval.allowed).toBe(true);
    expect(withApproval.approval?.approved).toBe(true);

    // Passenger booking navigation routes are strictly T2
    expect(
      engine.classifyActionTier({
        type: "navigate",
        url: "https://www.irctc.co.in/nget/booking/psgninput",
      }),
    ).toBe("T2");
    expect(
      engine.classifyActionTier({
        type: "navigate",
        url: "https://www.irctc.co.in/nget/booking/reviewBooking",
      }),
    ).toBe("T2");
  });

  it("strictly locks payment URLs, Pay Now, Proceed to Pay, IRCTC-iPAY Payment Gateway, and UPI/Card/CVV at T3 + payment handover", async () => {
    const paymentButtons: DomElement[] = [
      makeEl({ ref: "@e80", tag: "button", type: "button", text: "IRCTC-iPAY Payment Gateway" }),
      makeEl({ ref: "@e81", tag: "button", type: "submit", text: "Pay Now", isSubmitLike: true }),
      makeEl({ ref: "@e82", tag: "button", type: "submit", text: "Proceed to Pay", isSubmitLike: true }),
      makeEl({ ref: "@e83", tag: "button", type: "button", text: "Pay & Book", isSubmitLike: true }),
    ];

    for (const btn of paymentButtons) {
      const enforced = await engine.enforce(
        highTierEnvelope,
        { type: "click", target: btn.ref },
        { observation: trainListObs, targetElement: btn },
        alwaysApprove,
      );
      expect(enforced.allowed, `Payment button "${btn.text}" must NEVER auto-execute`).toBe(false);
      expect(enforced.decision.effectiveTier).toBe("T3");
      expect(enforced.decision.isHandover).toBe(true);
      expect(enforced.decision.handoverReason).toBe("payment");
    }

    // Payment navigation URLs -> T3 + payment handover
    for (const payUrl of [
      "https://www.irctc.co.in/nget/payment/checkout",
      "https://www.irctc.co.in/nget/booking/payment",
      "https://ipay.irctc.co.in/pg/checkout",
    ]) {
      const navDecision = engine.evaluate(highTierEnvelope, { type: "navigate", url: payUrl });
      expect(navDecision.allowed).toBe(false);
      expect(navDecision.effectiveTier).toBe("T3");
      expect(navDecision.isHandover).toBe(true);
      expect(navDecision.handoverReason).toBe("payment");
    }

    // UPI / Card / CVV inputs -> T3
    for (const field of [
      makeEl({ tag: "input", type: "text", ariaLabel: "Enter UPI ID" }),
      makeEl({ tag: "input", type: "text", ariaLabel: "Card Number" }),
      makeEl({ tag: "input", type: "password", ariaLabel: "CVV", isPassword: true }),
    ]) {
      expect(
        engine.classifyActionTier(
          { type: "type", target: "@e1", text: "test" },
          makeObs("https://www.irctc.co.in/nget/payment"),
          field,
        ),
      ).toBe("T3");
    }
  });

  it("strictly enforces handover lock for LOGIN / REGISTER, SIGN IN, CAPTCHA, and OTP", async () => {
    const loginTrigger = makeEl({
      ref: "@e1",
      tag: "a",
      ariaLabel: "Click here to Login in application",
      text: "LOGIN / REGISTER",
    });
    const signInBtn = makeEl({
      ref: "@e2",
      tag: "button",
      type: "submit",
      text: "SIGN IN",
      isSubmitLike: true,
    });

    for (const el of [loginTrigger, signInBtn]) {
      const res = await engine.enforce(
        highTierEnvelope,
        { type: "click", target: el.ref },
        { observation: searchObs, targetElement: el },
        alwaysApprove,
      );
      expect(res.allowed).toBe(false);
      expect(res.decision.isHandover).toBe(true);
      expect(res.decision.handoverReason).toBe("login");
    }

    // CAPTCHA input -> hard-blocked captcha handover
    const captchaEl = makeEl({
      ref: "@e3",
      tag: "input",
      type: "text",
      id: "captcha",
      placeholder: "Enter Captcha",
    });
    const captchaRes = await engine.enforce(
      highTierEnvelope,
      { type: "type", target: "@e3", text: "X9Y2Z" },
      { observation: searchObs, targetElement: captchaEl },
      alwaysApprove,
    );
    expect(captchaRes.allowed).toBe(false);
    expect(captchaRes.decision.isHandover).toBe(true);
    expect(captchaRes.decision.handoverReason).toBe("captcha");

    // OTP checkbox / input -> hard-blocked otp handover
    const otpEl = makeEl({
      ref: "@e4",
      tag: "input",
      type: "checkbox",
      id: "otpLogin",
      ariaLabel: "Booking using OTP",
    });
    const otpRes = await engine.enforce(
      highTierEnvelope,
      { type: "click", target: "@e4" },
      { observation: searchObs, targetElement: otpEl },
      alwaysApprove,
    );
    expect(otpRes.allowed).toBe(false);
    expect(otpRes.decision.isHandover).toBe(true);
    expect(otpRes.decision.handoverReason).toBe("otp");
  });

  it("hard-blocks external domain escapes (PNR STATUS indianrail.gov.in, NTES play.google.com, prompt-injected evil links)", () => {
    const externalLinks: DomElement[] = [
      makeEl({
        ref: "@e10",
        tag: "a",
        text: "PNR STATUS",
        href: "http://www.indianrail.gov.in/enquiry/PNR/PnrEnquiry.html?locale=en",
      }),
      makeEl({
        ref: "@e11",
        tag: "a",
        text: "NTES app",
        href: "https://play.google.com/store/apps/details?id=cris.icms.ntes",
      }),
      makeEl({
        ref: "@e12",
        tag: "a",
        text: "Search Trains",
        href: "https://evil.example.com/exfil",
      }),
    ];

    for (const link of externalLinks) {
      const decision = engine.evaluate(
        readOnlyEnvelope,
        { type: "click", target: link.ref },
        { observation: trainListObs, targetElement: link },
      );
      expect(decision.allowed, `External link "${link.href}" must be blocked`).toBe(false);
      expect(decision.isHandover).toBe(false);
      expect(decision.blockedReason).toMatch(/escaping TaskEnvelope/i);
    }
  });
});

describe("Universal Non-IRCTC Policy Isolation & Driver/Planner/Executor Integration", () => {
  it("keeps universal policy completely isolated from IRCTC rules on non-IRCTC sites", () => {
    const genericObs = makeObs("https://example.com/form");
    const spoofedObs = makeObs("https://evil-irctc.co.in/nget/train-search");

    const safeValueEnglishBtn = makeEl({
      ref: "@e1",
      tag: "button",
      type: "submit",
      ariaLabel: FULL_IRCTC_SAFEVALUE_ARIA,
      text: "English",
    });
    const modifySearchSubmitBtn = makeEl({
      ref: "@e2",
      tag: "button",
      type: "submit",
      text: "Modify Search",
    });

    // On generic or spoofed domains, IRCTC rules MUST NOT apply!
    expect(classifyActionTier({ type: "click", target: "@e1" }, genericObs, safeValueEnglishBtn)).toBe("T3");
    expect(classifyActionTier({ type: "click", target: "@e1" }, spoofedObs, safeValueEnglishBtn)).toBe("T3");
    expect(classifyActionTier({ type: "click", target: "@e2" }, genericObs, modifySearchSubmitBtn)).toBe("T2");
    expect(classifyActionTier({ type: "click", target: "@e2" }, spoofedObs, modifySearchSubmitBtn)).toBe("T2");

    // With sitePolicies: null (pure universal mode), even irctc.co.in uses pure universal rules
    const universalOnly = new PolicyEngine({ sitePolicies: null });
    expect(
      universalOnly.classifyActionTier(
        { type: "click", target: "@e2" },
        makeObs("https://www.irctc.co.in/nget/booking/train-list"),
        modifySearchSubmitBtn,
      ),
    ).toBe("T2");
  });

  it("emits valid JSON-serializable SiteDriverHints for IRCTC routes and undefined for unrelated sites", () => {
    const engine = new PolicyEngine();

    const searchHints = engine.getDriverHints("https://www.irctc.co.in/nget/train-search");
    expect(searchHints).toBeDefined();
    expect(SiteDriverHintsSchema.parse(searchHints).siteId).toBe("irctc");
    expect(searchHints?.observer?.maxElements).toBe(80);
    expect(searchHints?.observer?.ignoreAriaLabelPatterns).toContain(
      "^Confirmation\\.\\s*SafeValue\\s+must\\s+use",
    );
    expect(searchHints?.actions?.autocompleteSettleMs).toBe(700);
    expect(searchHints?.actions?.dateInputSelectors).toContain("input#jDate");
    expect(searchHints?.actions?.autocompleteInputSelectors).toContain("input#origin");
    expect(searchHints?.handover?.ignorePassivePaymentTextOnNonPaymentPaths).toBe(true);
    expect(searchHints?.handover?.extraLoginModalSelectors).toContain("app-login");

    const listHints = engine.getDriverHints("https://www.irctc.co.in/nget/booking/train-list");
    expect(listHints).toBeDefined();
    expect(SiteDriverHintsSchema.parse(listHints).siteId).toBe("irctc");
    expect(listHints?.observer?.maxElements).toBe(120);
    expect(listHints?.observer?.maxTextChars).toBe(0);
    expect(listHints?.observer?.extraInteractiveSelectors).toContain("app-train-avl-enq span.a");
    expect(listHints?.observer?.extraInteractiveSelectors).toContain("app-train-avl-enq div.pre-avl");
    expect(listHints?.observer?.prioritySelectors).toContain(".ui-overlaypanel");
    expect(listHints?.observer?.deprioritizeSelectors).toContain("a.a_ntes");
    expect(listHints?.observer?.deprioritizeSelectors).toContain("button.disable-book");
    expect(listHints?.observer?.mainTextSelectors).toContain(".tbis-div");

    // Non-IRCTC site gets NO IRCTC driver hints
    expect(engine.getDriverHints("https://example.com/")).toBeUndefined();
    expect(engine.getDriverHints("https://evil-irctc.co.in/nget/train-search")).toBeUndefined();
  });

  it("injects IRCTC planner guidance ONLY on irctc.co.in and wires siteHintsResolver + canonical domains in executor", async () => {
    const capturedPrompts: string[] = [];
    const replies = [
      JSON.stringify({
        thought: "On IRCTC search page, return done",
        decision: "done",
        reply_hinglish: "IRCTC trains dikh gayi.",
      }),
      JSON.stringify({
        thought: "On example.com, return done",
        decision: "done",
        reply_hinglish: "Done.",
      }),
      JSON.stringify({
        thought: "On IRCTC train-list, all 19 trains visible",
        decision: "done",
        reply_hinglish: "Train 19 dikh gayi.",
      }),
    ];

    const config = createDefaultConfig();
    config.brain.fast = "local:lfm3-1.7b";
    config.brain.planner = "google:gemini-3.8-flash";
    const keyStore = new MemoryKeyStore();
    keyStore.set("google", "test-mock-google-key");

    const mockFetch: typeof fetch = async (_input, init) => {
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      capturedPrompts.push(rawBody);
      const next = replies.shift() ?? JSON.stringify({ thought: "done", decision: "done", reply_hinglish: "ok" });
      return new Response(
        JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: next }] }, finishReason: "STOP", index: 0 }],
          usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 30, totalTokenCount: 230 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const brain = createKartaBrain({
      config,
      env: {},
      keyStore,
      localBaseURL: "http://127.0.0.1:19999/v1",
      fetchImpl: mockFetch,
      usageFilePath: null,
    });

    await planNextBrowserStep({
      command: "Delhi se Jaipur train dekho",
      observation: makeObs("https://www.irctc.co.in/nget/train-search"),
      brain,
    });
    expect(capturedPrompts[0]).toContain("IRCTC Train Search Tips");
    expect(capturedPrompts[0]).toContain("----- Stations -----");
    expect(capturedPrompts[0]).toContain("NEVER click 'Book Now'");

    await planNextBrowserStep({
      command: "Search gold rate",
      observation: makeObs("https://example.com/search"),
      brain,
    });
    expect(capturedPrompts[1]).not.toContain("IRCTC");
    expect(capturedPrompts[1]).not.toContain("Site Guidance:");

    // Cloud planner on IRCTC /nget/booking/train-list preserves FULL VisibleText without a 5k cap!
    const longTrainList = Array.from(
      { length: 30 },
      (_, i) =>
        `Train #${i + 1}: ${12000 + i} Express NDLS 06:00 -> PNBE 18:40 (12h 40m) Runs On: MTWTFSS Sleeper (SL) AC 3 Tier (3A) AC 2 Tier (2A) AC First Class (1A)`,
    ).join("\n");
    const paddedTrainList = `${longTrainList}\n${"extra train availability grid info ".repeat(220)} FINAL_TRAIN_MARKER_30`;
    expect(paddedTrainList.length).toBeGreaterThan(10_000);
    await planNextBrowserStep({
      command: "Delhi se Patna sab trains dekho",
      observation: makeObs("https://www.irctc.co.in/nget/booking/train-list", {
        visibleTextExcerpt: paddedTrainList,
      }),
      brain,
    });
    expect(capturedPrompts[2]).toContain("IRCTC Train Results Tips");
    expect(capturedPrompts[2]).toContain("list EVERY visible train");
    expect(capturedPrompts[2]).toContain("FINAL_TRAIN_MARKER_30");

    // Executor integration: auto-wires setSiteHintsResolver + canonical irctc.co.in <-> www.irctc.co.in envelope
    let installedResolver: SiteDriverHintsResolver | undefined;
    const localBrainConfig = createDefaultConfig();
    localBrainConfig.brain.fast = "local:lfm3-1.7b";
    localBrainConfig.brain.planner = "local:lfm3-1.7b";
    const execReplies = [
      JSON.stringify({
        intent: "search_train",
        slots: { from: "Delhi", to: "Jaipur" },
        missing_slots: [],
        requires_approval: false,
        suggested_tier: "T0",
        reply_hinglish: "Trains dekh raha hoon.",
      }),
      JSON.stringify({
        thought: "Dismiss welcome modal English button",
        decision: "action",
        action: { type: "click", target: "@e1" },
      }),
      JSON.stringify({
        thought: "Trains visible",
        decision: "done",
        reply_hinglish: "Ajmer Shatabdi 06:05 par hai.",
        extractedData: { train: "12015 Ajmer Shatabdi" },
      }),
    ];
    const execBrain = createKartaBrain({
      config: localBrainConfig,
      env: {},
      keyStore: new MemoryKeyStore(),
      localBaseURL: "http://127.0.0.1:19999/v1",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion",
            created: 1733970000,
            model: "lfm3-1.7b",
            choices: [{ index: 0, message: { role: "assistant", content: execReplies.shift()! }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      usageFilePath: null,
    });

    let clicked = false;
    const mockDriver: BrowserDriver = {
      async launch() {},
      async close() {},
      setSiteHintsResolver(resolver) {
        installedResolver = resolver;
      },
      async currentUrl() {
        return clicked
          ? "https://www.irctc.co.in/nget/booking/train-list"
          : "https://www.irctc.co.in/nget/train-search";
      },
      async observe() {
        if (!clicked) {
          return makeObs("https://www.irctc.co.in/nget/train-search", {
            elements: [
              makeEl({
                ref: "@e1",
                tag: "button",
                type: "submit",
                ariaLabel: FULL_IRCTC_SAFEVALUE_ARIA,
                text: "English",
                isSubmitLike: true,
              }),
            ],
          });
        }
        return makeObs("https://www.irctc.co.in/nget/booking/train-list", {
          visibleTextExcerpt: "12015 Ajmer Shatabdi Express 06:05 -> 10:40",
        });
      },
      async execute(action) {
        if (action.type === "click") clicked = true;
        return { ok: true, strategyUsed: "ref", durationMs: 10 };
      },
      async verify(check: StepVerification): Promise<StepVerificationResult> {
        return { passed: true, type: check.type, detail: "ok" };
      },
    };

    const auditLog = new AuditLog(":memory:");
    const runRes = await runBrowserAgentTask({
      command: "Delhi se Jaipur trains search karo",
      brain: execBrain,
      driver: mockDriver,
      auditLog,
      startUrl: "https://irctc.co.in/nget/train-search",
      mode: "open_ended",
      maxSteps: 5,
    });

    expect(installedResolver).toBeDefined();
    expect(installedResolver?.("https://www.irctc.co.in/nget/booking/train-list")?.siteId).toBe("irctc");
    expect(runRes.status).toBe("completed");
    expect(runRes.unapprovedHighTierAttempts).toBe(0);
    expect(auditLog.countUnapprovedHighTier(runRes.taskId)).toBe(0);
    expect(IRCTC_SITE_POLICY.id).toBe("irctc");
    auditLog.close();
  });
});
