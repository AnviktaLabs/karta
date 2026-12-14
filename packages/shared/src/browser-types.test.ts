import { describe, expect, it } from "vitest";
import {
  ActionExecutionResultSchema,
  AgentRunResultSchema,
  ApprovalRequestSchema,
  ApprovalResponseSchema,
  AuditEntryInputSchema,
  AuditEntrySchema,
  BrowserActionSchema,
  BrowserObservationSchema,
  DomElementSchema,
  DomRefSchema,
  findLocalModelEntry,
  HandoverDetectionSchema,
  ObserveOptionsSchema,
  PlannerNextStepSchema,
  PolicyDecisionSchema,
  RecipeSchema,
  RecipeStepSchema,
  SiteActionHintsSchema,
  SiteDriverHintsSchema,
  SiteHandoverHintsSchema,
  SiteObserveHintsSchema,
  StepVerificationResultSchema,
  StepVerificationSchema,
  TargetSelectorSchema,
  TaskEnvelopeSchema,
  type BrowserDriver,
} from "./index.js";

describe("shared browser-types schemas & Week 2 model catalog", () => {
  it("validates DOM refs, elements, handover detection, and enforces untrusted: true on BrowserObservation", () => {
    expect(DomRefSchema.safeParse("@e1").success).toBe(true);
    expect(DomRefSchema.safeParse("@e42").success).toBe(true);
    expect(DomRefSchema.safeParse("@e0").success).toBe(false);
    expect(DomRefSchema.safeParse("e1").success).toBe(false);
    expect(DomRefSchema.safeParse("@e-1").success).toBe(false);

    const elem = DomElementSchema.parse({
      ref: "@e3",
      tag: "button",
      role: "button",
      name: "Submit Order",
      text: "Submit Order",
      type: "submit",
      isSubmitLike: true,
      bbox: { x: 120, y: 340, width: 140, height: 40 },
    });
    expect(elem.disabled).toBe(false);
    expect(elem.isPassword).toBe(false);
    expect(elem.isSubmitLike).toBe(true);

    const handover = HandoverDetectionSchema.parse({
      detected: true,
      reason: "captcha",
      message: "Is page par CAPTCHA hai — PC par aap khud bharein, phir 'continue' bhejein.",
      matchedSignals: ["iframe[src*='recaptcha']", ".g-recaptcha"],
    });
    expect(handover.reason).toBe("captcha");

    const obs = BrowserObservationSchema.parse({
      url: "http://127.0.0.1:45123/portal/gst",
      title: "GSTIN Lookup",
      focusedRef: "@e3",
      elements: [elem],
      visibleTextExcerpt: "Enter GSTIN and complete CAPTCHA",
      truncated: false,
      redactedCount: 1,
      handoverDetected: handover,
      domHash: "sha256:abc123",
      timestamp: "2026-12-12T15:50:00.000Z",
    });
    expect(obs.untrusted).toBe(true);
    expect(obs.redactedCount).toBe(1);
    expect(obs.elements).toHaveLength(1);

    // Must reject untrusted: false — observations are ALWAYS untrusted (§5.3)
    expect(
      BrowserObservationSchema.safeParse({
        url: "http://127.0.0.1:45123/",
        untrusted: false,
        timestamp: "2026-12-12T15:50:00.000Z",
      }).success,
    ).toBe(false);

    expect(
      ObserveOptionsSchema.parse({
        maxElements: 60,
        maxTextChars: 1200,
        activeSecrets: { irctc_pass: "s3cr3t" },
      }).maxElements,
    ).toBe(60);

    // 0 = unlimited visible text; large budgets (>20k) are also permitted
    expect(ObserveOptionsSchema.parse({ maxTextChars: 0 }).maxTextChars).toBe(0);
    expect(SiteObserveHintsSchema.parse({ maxTextChars: 0 }).maxTextChars).toBe(0);
    expect(SiteObserveHintsSchema.parse({ maxTextChars: 50_000 }).maxTextChars).toBe(50_000);

    const hints = SiteDriverHintsSchema.parse({
      siteId: "irctc",
      observer: SiteObserveHintsSchema.parse({
        maxElements: 120,
        maxTextChars: 2400,
        prioritySelectors: ["[role='dialog']", ".ui-autocomplete-panel"],
        readonlyButtonLabels: ["English", "Search Trains"],
      }),
      handover: SiteHandoverHintsSchema.parse({
        nonPaymentPathPrefixes: ["/nget/train-search", "/nget/booking/train-list"],
        paymentUrlPatterns: ["/nget/payment", "ipay"],
        ignorePassivePaymentTextOnNonPaymentPaths: true,
        ignorePaymentScriptSignalsOnNonPaymentPaths: true,
      }),
      actions: SiteActionHintsSchema.parse({
        autocompleteSettleMs: 500,
        autocompleteInputSelectors: ["#origin input", "#destination input"],
        dropdownTriggerSelectors: ["p-dropdown"],
        dropdownOptionSelectors: ["li[role='option']"],
        dateInputSelectors: ["#jDate input"],
      }),
    });
    expect(hints.siteId).toBe("irctc");
    expect(
      ObserveOptionsSchema.parse({
        maxElements: 80,
        siteHints: hints,
      }).siteHints?.siteId,
    ).toBe("irctc");
    expect(SiteDriverHintsSchema.safeParse({ siteId: "" }).success).toBe(false);
  });

  it("validates multi-strategy TargetSelector, StepVerification, and ActionExecutionResult", () => {
    expect(TargetSelectorSchema.safeParse({}).success).toBe(false);
    expect(TargetSelectorSchema.safeParse({ ref: "@e1" }).success).toBe(true);
    expect(TargetSelectorSchema.safeParse({ css: "input[name='q']" }).success).toBe(true);
    expect(TargetSelectorSchema.safeParse({ role: "button", name: "Search" }).success).toBe(true);
    expect(TargetSelectorSchema.safeParse({ label: "From Station" }).success).toBe(true);
    expect(TargetSelectorSchema.safeParse({ placeholder: "Enter GSTIN" }).success).toBe(true);
    expect(TargetSelectorSchema.safeParse({ text: "Book Ticket" }).success).toBe(true);

    const check = StepVerificationSchema.parse({
      type: "value_equals",
      target: { label: "Query" },
      value: "mechanical keyboard",
      timeoutMs: 3000,
    });
    expect(check.type).toBe("value_equals");

    const verRes = StepVerificationResultSchema.parse({
      passed: true,
      type: "url_contains",
      detail: "URL contains /shop",
      actual: "http://127.0.0.1:5000/shop?q=laptop",
    });
    expect(verRes.passed).toBe(true);

    const execRes = ActionExecutionResultSchema.parse({
      ok: true,
      strategyUsed: "role",
      durationMs: 42,
    });
    expect(execRes.strategyUsed).toBe("role");
  });

  it("validates RecipeSchema with {{slot}} templates, fallbackTargets, and target enforcement", () => {
    const recipe = RecipeSchema.parse({
      id: "irctc_train_search",
      name: "IRCTC Train Search",
      description: "Search trains between two stations on mock IRCTC portal",
      intents: ["search_train"],
      domains: ["127.0.0.1", "localhost", "irctc.co.in"],
      requiredSlots: ["from", "to"],
      optionalSlots: ["date"],
      clarifyQuestions: {
        from: "Aap kis station se jaana chahte hain?",
        to: "Aapko kis station tak ki train dekhni hai?",
      },
      maxTier: "T1",
      allowLoopback: true,
      steps: [
        {
          id: "open-portal",
          description: "Open IRCTC search page",
          action: { type: "navigate", url: "{{baseUrl}}/portal/irctc" },
          verify: { type: "url_contains", value: "/portal/irctc" },
        },
        {
          id: "type-from",
          description: "Enter origin station",
          action: { type: "type", text: "{{from}}" },
          target: { label: "From Station", css: "#from-station" },
          fallbackTargets: [{ placeholder: "Origin station" }],
          verify: { type: "value_equals", target: { css: "#from-station" }, value: "{{from}}" },
          retries: 2,
        },
        {
          id: "submit-search",
          description: "Click search button",
          action: { type: "click", target: "Search Trains" },
          target: { role: "button", name: "Search Trains" },
          tierOverride: "T1",
        },
      ],
    });
    expect(recipe.steps).toHaveLength(3);
    expect(recipe.maxTier).toBe("T1");

    // Step with click/type/select must provide either step.target or action.target
    expect(
      RecipeStepSchema.safeParse({
        id: "missing-target",
        description: "Click without any target",
        action: { type: "click" },
      }).success,
    ).toBe(false);
  });

  it("validates TaskEnvelope, PolicyDecision, ApprovalRequest/Response, and AuditEntry", () => {
    const envelope = TaskEnvelopeSchema.parse({
      taskId: "task-001",
      command: "Delhi se Jaipur ki train dekho",
      intent: "search_train",
      allowedDomains: ["127.0.0.1"],
      allowLoopback: true,
      maxTier: "T1",
      allowedActionTypes: ["observe", "navigate", "click", "type", "select"],
      frozenAt: "2026-12-12T15:50:00.000Z",
    });
    expect(envelope.untrustedFirewall).toBe(true);

    expect(
      TaskEnvelopeSchema.safeParse({
        ...envelope,
        untrustedFirewall: false,
      }).success,
    ).toBe(false);

    const decision = PolicyDecisionSchema.parse({
      allowed: false,
      effectiveTier: "T2",
      requiresApproval: true,
      blockedReason: "Submit button requires explicit T2 user approval.",
      isHandover: false,
    });
    expect(decision.requiresApproval).toBe(true);

    const approvalReq = ApprovalRequestSchema.parse({
      taskId: "task-001",
      stepId: "submit-feedback",
      tier: "T2",
      action: { type: "click", target: "@e7" },
      reason: "Form submission is T2 consequential",
      summaryHinglish: "Kya main yeh feedback form submit kar doon?",
      targetDescription: 'button "Submit Feedback"',
      url: "http://127.0.0.1:4000/forms/feedback",
    });
    expect(approvalReq.tier).toBe("T2");

    const approvalRes = ApprovalResponseSchema.parse({
      approved: true,
      channel: "scripted",
      respondedAt: "2026-12-12T15:50:05.000Z",
    });
    expect(approvalRes.approved).toBe(true);

    const auditEntry = AuditEntrySchema.parse({
      id: "evt-1",
      taskId: "task-001",
      seq: 1,
      timestamp: "2026-12-12T15:50:01.000Z",
      eventType: "model_decision",
      role: "fast",
      provider: "local",
      modelId: "lfm3-1.7b",
      isLocal: true,
      tier: "T1",
      actionType: "type",
      summary: "Parsed intent search_train",
      inputTokens: 210,
      outputTokens: 48,
      durationMs: 1420,
    });
    expect(auditEntry.detailsJson).toBe("{}");

    const auditInput = AuditEntryInputSchema.parse({
      taskId: "task-001",
      eventType: "task_start",
      summary: "Started browser task",
    });
    expect(auditInput.id).toBeUndefined();
  });

  it("validates PlannerNextStepSchema across action, done, clarify, and handover decisions", () => {
    const actionStep = PlannerNextStepSchema.parse({
      thought: "Type query in the search box @e2",
      decision: "action",
      action: { type: "type", target: "@e2", text: "gold rate" },
    });
    expect(actionStep.decision).toBe("action");
    expect(BrowserActionSchema.safeParse(actionStep.action).success).toBe(true);

    const doneStep = PlannerNextStepSchema.parse({
      thought: "Found the cheapest item on the page",
      decision: "done",
      reply_hinglish: "Sabse sasta keyboard Rs 1,499 ka hai.",
      extractedData: { product: "KeyPro Mini", price: "1499" },
    });
    expect(doneStep.extractedData?.price).toBe("1499");

    const clarifyStep = PlannerNextStepSchema.parse({
      thought: "Date is missing from command",
      decision: "clarify",
      question_hinglish: "Aapko kis date ka ticket chahiye?",
    });
    expect(clarifyStep.question_hinglish).toContain("date");

    const handoverStep = PlannerNextStepSchema.parse({
      thought: "Page shows an image CAPTCHA",
      decision: "handover",
      handoverReason: "captcha",
      handoverMessage: "Is page par CAPTCHA hai — kripya aap khud bharein.",
    });
    expect(handoverStep.handoverReason).toBe("captcha");

    // Cross-field invariants must fail when required payload is missing
    expect(
      PlannerNextStepSchema.safeParse({ thought: "Missing action", decision: "action" }).success,
    ).toBe(false);
    expect(
      PlannerNextStepSchema.safeParse({ thought: "Missing reply", decision: "done" }).success,
    ).toBe(false);
    expect(
      PlannerNextStepSchema.safeParse({ thought: "Missing question", decision: "clarify" }).success,
    ).toBe(false);
    expect(
      PlannerNextStepSchema.safeParse({ thought: "Missing reason", decision: "handover" }).success,
    ).toBe(false);
  });

  it("validates AgentRunResultSchema and isolates mutable default objects", () => {
    const r1 = AgentRunResultSchema.parse({
      taskId: "t-1",
      status: "completed",
      mode: "recipe",
      recipeId: "shop_search",
      stepsTaken: 4,
      localSteps: 4,
      cloudSteps: 0,
      interventions: 0,
      unapprovedHighTierAttempts: 0,
      replyHinglish: "Kaam poora ho gaya.",
    });
    r1.usage.totalTokens = 9999;

    const r2 = AgentRunResultSchema.parse({
      taskId: "t-2",
      status: "handover",
      mode: "open_ended",
      stepsTaken: 2,
      localSteps: 1,
      cloudSteps: 1,
      interventions: 1,
      unapprovedHighTierAttempts: 0,
      handoverReason: "otp",
      replyHinglish: "OTP aap khud enter karein.",
    });
    expect(r2.usage.totalTokens).toBe(0);

    // Compile-time interface check for BrowserDriver
    const mockDriver: BrowserDriver = {
      async launch() {},
      async close() {},
      async observe() {
        return BrowserObservationSchema.parse({
          url: "about:blank",
          timestamp: new Date().toISOString(),
        });
      },
      async execute() {
        return { ok: true };
      },
      async verify(check) {
        return { passed: true, type: check.type, detail: "ok" };
      },
      async currentUrl() {
        return "about:blank";
      },
    };
    expect(typeof mockDriver.observe).toBe("function");
  });

  it("reflects Week 2 verified Apache-2.0 metadata for gemma-4-e2b and Lite-tier winner notes for lfm3-1.7b", () => {
    const gemma = findLocalModelEntry("gemma-4-e2b");
    expect(gemma).toBeDefined();
    expect(gemma!.licenseBadge).toBe("Apache-2.0 (OSI open source)");
    expect(gemma!.licenseUrl).toBe("https://www.apache.org/licenses/LICENSE-2.0");
    expect(gemma!.isOsiOpenSource).toBe(true);
    expect(gemma!.requiresDownloadAcceptance).toBe(false);
    expect(gemma!.notes).toContain("Week 2");

    const lfm3 = findLocalModelEntry("lfm3-1.7b");
    expect(lfm3).toBeDefined();
    expect(lfm3!.notes).toContain("Week 2");
    expect(lfm3!.notes).toContain("Lite-tier");
  });
});
