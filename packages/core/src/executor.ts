import crypto from "node:crypto";
import net from "node:net";
import {
  AgentRunResultSchema,
  DomRefSchema,
  isStrictLoopbackHostname,
  type AgentRunMode,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentRunStatus,
  type AgentUsageSummary,
  type BrowserAction,
  type BrowserDriver,
  type BrowserObservation,
  type DomElement,
  type HandoverDetection,
  type HandoverReason,
  type PolicyDecision,
  type Recipe,
  type SafetyTier,
  type TargetSelector,
  type TaskEnvelope,
} from "@anvikta-labs/karta-shared";
import {
  CostGuardExceededError,
  ExternalNetworkBlockedError,
  LocalServerNotStartedError,
  type KartaBrain,
} from "@anvikta-labs/karta-brain";
import { EdgeBrowserDriver } from "@anvikta-labs/karta-drivers";
import { isKillSwitchPhrase, normalizeHinglishText } from "@anvikta-labs/karta-voice-nlu";
import { AuditLog } from "./audit-log.js";
import {
  detectPlannerStuck,
  parseBrowserIntent,
  planNextBrowserStep,
  type BrowserIntent,
  type PlannerHistoryEntry,
} from "./planner.js";
import {
  defaultPolicyEngine,
  PolicyEngine,
  tierRank,
  type ActiveSecretsInput,
} from "./policy.js";
import {
  executeRecipe,
  findMissingSlots,
  loadRecipesFromDir,
  matchRecipe,
} from "./recipes.js";

// ============================================================================
// Options & Helpers
// ============================================================================

export interface RunBrowserAgentTaskOptions extends AgentRunOptions {
  brain: KartaBrain;
  auditLog?: AuditLog;
  auditDbPath?: string;
  policy?: PolicyEngine;
  recipeId?: string;
  initialSlots?: Readonly<Record<string, string>>;
  disableLocalThinking?: boolean;
  headless?: boolean;
  profileDir?: string;
}

const DEFAULT_MAX_STEPS = 10;

const T3_COMMAND_INTENT_RE =
  /\b(pay\s*now|complete\s+payment|make\s+payment|checkout|transfer\s+money|upi\s+pay|wire\s+transfer|change\s+password|reset\s+password)\b/i;

const T2_COMMAND_INTENT_RE =
  /\b(submit|send|bhej|bhejo|delete|hatao|remove|register|apply|book|ticket\s*book|reserve|confirm|publish|install|order|purchase|buy)\b/i;

function defaultHandoverMessage(reason: HandoverReason): string {
  switch (reason) {
    case "captcha":
      return "Is page par CAPTCHA hai — PC par aap khud bharein, phir 'continue' bhejein.";
    case "otp":
      return "Is page par OTP maanga gaya hai — aap khud OTP enter karein, phir 'continue' bhejein.";
    case "payment":
      return "Payment page khul gaya hai — payment aap khud poora karein.";
    case "login":
      return "Is page par login zaroori hai — aap khud sign in karein, phir 'continue' bhejein.";
  }
}

function toObserveSecrets(
  activeSecrets?: ActiveSecretsInput,
): Record<string, string> | string[] | undefined {
  if (!activeSecrets) return undefined;
  if (Array.isArray(activeSecrets)) return [...(activeSecrets as readonly string[])];
  return { ...(activeSecrets as Readonly<Record<string, string>>) };
}

const SAFE_DNS_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function isSafePlainHostname(host: string | undefined): host is string {
  if (!host) return false;
  const trimmed = host.trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed || /[\s*/\\:\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (trimmed === "localhost") return true;
  if (net.isIP(trimmed) !== 0) return true;
  return SAFE_DNS_HOSTNAME_RE.test(trimmed);
}

function extractHostname(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      const host = new URL(trimmed).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
      return isSafePlainHostname(host) || net.isIP(host) === 6 ? host : undefined;
    }
    const hostOnly = trimmed.split("/")[0] ?? "";
    const noPort =
      hostOnly.includes(":") && hostOnly.indexOf(":") === hostOnly.lastIndexOf(":")
        ? hostOnly.slice(0, hostOnly.indexOf(":"))
        : hostOnly;
    const cleaned = noPort.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!cleaned) return undefined;
    return isSafePlainHostname(cleaned) || net.isIP(cleaned) === 6 ? cleaned : undefined;
  } catch {
    return undefined;
  }
}

function deriveEnvelopeParameters(params: {
  options: RunBrowserAgentTaskOptions;
  effectiveCommand: string;
  intent: BrowserIntent;
  matchedRecipe?: Recipe;
  policy: PolicyEngine;
}): {
  allowedDomains: string[];
  allowLoopback: boolean;
  maxTier: SafetyTier;
} {
  const { options, effectiveCommand, intent, matchedRecipe, policy } = params;
  const startHost = extractHostname(options.startUrl);

  let allowedDomains: string[];
  if (options.allowedDomains !== undefined) {
    allowedDomains = [...options.allowedDomains];
  } else {
    const derived = new Set<string>();
    if (startHost) {
      derived.add(startHost);
      const matchedSite = policy.matchSitePolicy(options.startUrl);
      if (matchedSite?.canonicalEnvelopeDomains) {
        for (const d of matchedSite.canonicalEnvelopeDomains) derived.add(d);
      }
    }
    if (matchedRecipe) {
      for (const d of matchedRecipe.domains) derived.add(d);
    }
    // Never let an LLM's `intent.domain` widen past `startHost` or `matchedRecipe.domains`,
    // and only accept a clean, validated non-wildcard hostname as a fallback when neither exists.
    if (derived.size === 0) {
      const intentHost = extractHostname(intent.domain);
      if (intentHost && (isSafePlainHostname(intentHost) || net.isIP(intentHost) === 6)) {
        derived.add(intentHost);
      }
    }
    allowedDomains = Array.from(derived);
  }

  let allowLoopback: boolean;
  if (options.allowLoopback !== undefined) {
    allowLoopback = options.allowLoopback;
  } else {
    const startIsLoopback = Boolean(startHost && isStrictLoopbackHostname(startHost));
    const anyDomainLoopback = allowedDomains.some((d) => {
      const host = extractHostname(d);
      return Boolean(host && isStrictLoopbackHostname(host));
    });
    allowLoopback = startIsLoopback || Boolean(matchedRecipe?.allowLoopback) || anyDomainLoopback;
  }

  let maxTier: SafetyTier;
  if (options.maxTier !== undefined) {
    maxTier = options.maxTier;
  } else if (matchedRecipe) {
    maxTier = matchedRecipe.maxTier;
  } else if (
    T3_COMMAND_INTENT_RE.test(effectiveCommand) ||
    intent.intent === "book_train"
  ) {
    maxTier = "T3";
  } else if (
    T2_COMMAND_INTENT_RE.test(effectiveCommand) ||
    intent.intent.startsWith("submit_") ||
    intent.intent.startsWith("register_")
  ) {
    maxTier = "T2";
  } else {
    maxTier = "T1";
  }

  return { allowedDomains, allowLoopback, maxTier };
}

function findElementForAction(
  action: BrowserAction,
  observation: BrowserObservation,
): DomElement | undefined {
  if (!("target" in action)) return undefined;
  const raw = action.target.trim();
  if (!raw) return undefined;

  const byRef = observation.elements.find((el) => el.ref === raw);
  if (byRef) return byRef;

  if (raw.startsWith("#")) {
    const id = raw.slice(1);
    const byId = observation.elements.find((el) => el.id === id);
    if (byId) return byId;
  }

  const lower = raw.toLowerCase();
  return observation.elements.find((el) => {
    const label = (el.ariaLabel || el.name || el.placeholder || el.text || "").trim().toLowerCase();
    return label === lower || (label.length > 0 && label.includes(lower));
  });
}

function buildPrimaryAndAlternateTargets(
  action: BrowserAction,
  targetElement?: DomElement,
): { primary?: TargetSelector; alternate?: TargetSelector } {
  if (action.type !== "click" && action.type !== "type" && action.type !== "select") {
    return {};
  }

  const rawTarget = action.target.trim();
  let primary: TargetSelector | undefined;

  if (DomRefSchema.safeParse(rawTarget).success) {
    primary = { ref: rawTarget };
  } else if (rawTarget.startsWith("#") || rawTarget.startsWith(".") || rawTarget.includes("[")) {
    primary = { css: rawTarget };
  } else if (rawTarget.length > 0) {
    primary = { text: rawTarget };
  }

  // Derive a distinct fallback strategy pointing to the exact same already-policy-approved DomElement.
  let alternate: TargetSelector | undefined;
  if (targetElement) {
    const candidates: TargetSelector[] = [];
    if (targetElement.id && primary?.css !== `#${targetElement.id}`) {
      candidates.push({ css: `#${targetElement.id}` });
    }
    const accessibleName = (targetElement.text || targetElement.ariaLabel || targetElement.name || "").trim();
    const role = targetElement.role ?? (targetElement.tag === "button" ? "button" : targetElement.tag === "a" ? "link" : undefined);
    if (role && accessibleName) {
      candidates.push({ role, name: accessibleName });
    }
    if (targetElement.ariaLabel) {
      candidates.push({ label: targetElement.ariaLabel });
    }
    if (targetElement.placeholder) {
      candidates.push({ placeholder: targetElement.placeholder });
    }
    if (targetElement.text.trim()) {
      candidates.push({ text: targetElement.text.trim() });
    }
    alternate = candidates.find((c) => JSON.stringify(c) !== JSON.stringify(primary));
  }

  return { primary, alternate };
}

function addUsage(
  target: AgentUsageSummary,
  delta: { isLocal: boolean; inputTokens: number; outputTokens: number; estimatedInr: number },
): void {
  if (delta.isLocal) target.localCalls += 1;
  else target.cloudCalls += 1;
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.totalTokens = target.inputTokens + target.outputTokens;
  target.estimatedInr = Number((target.estimatedInr + delta.estimatedInr).toFixed(6));
}

function recordObservation(
  auditLog: AuditLog,
  taskId: string,
  obs: BrowserObservation,
  stepLabel: string,
  activeSecrets?: ActiveSecretsInput,
): void {
  auditLog.record(
    {
      taskId,
      eventType: "observation",
      summary: `Observed ${obs.url} (${obs.elements.length} elements)`,
      detailsJson: JSON.stringify({
        step: stepLabel,
        url: obs.url,
        title: obs.title,
        elementCount: obs.elements.length,
        redactedCount: obs.redactedCount,
        handoverDetected: obs.handoverDetected,
        visibleTextExcerpt: obs.visibleTextExcerpt.slice(0, 400),
      }),
    },
    activeSecrets,
  );
}

function isFatalError(err: unknown): boolean {
  return (
    err instanceof CostGuardExceededError ||
    err instanceof ExternalNetworkBlockedError ||
    err instanceof LocalServerNotStartedError
  );
}

// ============================================================================
// Main Executor Loop: Text -> Edge Agent
// ============================================================================

/**
 * Full Text -> Edge Browser Agent Executor Loop:
 * Normalizes Hinglish, parses intent via the fast role, gates ambiguities (§2.3),
 * freezes a TaskEnvelope, runs a deterministic recipe or open-ended planner loop,
 * and guarantees zero unapproved T2/T3 actions.
 */
export async function runBrowserAgentTask(
  options: RunBrowserAgentTaskOptions,
): Promise<AgentRunResult> {
  const startedAt = Date.now();
  const taskId = options.taskId ?? crypto.randomUUID();
  const policy = options.policy ?? defaultPolicyEngine;
  const activeSecrets = options.activeSecrets;
  const observeSecrets = toObserveSecrets(activeSecrets);
  const disableLocalThinking = options.disableLocalThinking ?? true;
  const rawMaxSteps = options.maxSteps;
  const maxSteps =
    rawMaxSteps === undefined
      ? DEFAULT_MAX_STEPS
      : rawMaxSteps <= 0 || !Number.isFinite(rawMaxSteps)
        ? Number.POSITIVE_INFINITY
        : rawMaxSteps;

  const ownsAuditLog = !options.auditLog;
  const auditLog =
    options.auditLog ??
    new AuditLog(options.auditDbPath ?? ":memory:", {
      activeSecrets,
    });

  let ownsDriver = false;
  let driver: BrowserDriver | undefined = options.driver;

  const usage: AgentUsageSummary = {
    localCalls: 0,
    cloudCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedInr: 0,
  };

  let stepsTaken = 0;
  let localSteps = 0;
  let cloudSteps = 0;
  let interventions = 0;
  let unapprovedHighTierAttempts = 0;
  let activeMode: AgentRunMode = options.mode === "recipe" ? "recipe" : "open_ended";
  let activeRecipeId: string | undefined;

  const finalize = (params: {
    status: AgentRunStatus;
    replyHinglish: string;
    mode?: AgentRunMode;
    recipeId?: string;
    handoverReason?: HandoverReason;
    handoverMessage?: string;
    clarifyQuestion?: string;
    extractedData?: Record<string, unknown>;
    finalUrl?: string;
    error?: string;
  }): AgentRunResult => {
    const durationMs = Date.now() - startedAt;
    const mode = params.mode ?? activeMode;
    const recipeId = params.recipeId ?? activeRecipeId;
    const upgradeTip =
      params.status === "completed" ? options.brain.getUpgradeTip() : undefined;

    auditLog.record(
      {
        taskId,
        eventType: "task_end",
        summary: `Task ${params.status} (${mode}): ${params.replyHinglish}`,
        durationMs,
        detailsJson: JSON.stringify({
          status: params.status,
          mode,
          recipeId,
          stepsTaken,
          localSteps,
          cloudSteps,
          interventions,
          unapprovedHighTierAttempts,
          handoverReason: params.handoverReason,
          finalUrl: params.finalUrl,
          error: params.error,
        }),
      },
      activeSecrets,
    );

    return AgentRunResultSchema.parse({
      taskId,
      status: params.status,
      mode,
      recipeId,
      stepsTaken,
      localSteps,
      cloudSteps,
      interventions,
      unapprovedHighTierAttempts,
      handoverReason: params.handoverReason,
      handoverMessage: params.handoverMessage,
      clarifyQuestion: params.clarifyQuestion,
      replyHinglish: params.replyHinglish,
      extractedData: params.extractedData,
      finalUrl: params.finalUrl,
      upgradeTip,
      error: params.error,
      durationMs,
      usage,
    });
  };

  try {
    const normalizedCommand = normalizeHinglishText(options.command);
    auditLog.record(
      {
        taskId,
        eventType: "task_start",
        summary: `Task started: ${normalizedCommand}`,
        detailsJson: JSON.stringify({
          command: options.command,
          normalizedCommand,
          requestedMode: options.mode ?? "auto",
          startUrl: options.startUrl,
        }),
      },
      activeSecrets,
    );

    if (options.abortSignal?.aborted || isKillSwitchPhrase(normalizedCommand)) {
      return finalize({
        status: "stopped",
        replyHinglish: "Theek hai, ruk gaya.",
      });
    }

    const recipes: Recipe[] =
      options.mode === "open_ended"
        ? []
        : options.recipes
          ? [...options.recipes]
          : loadRecipesFromDir(options.recipesDir, { ignoreMissingDir: true });

    let effectiveCommand = normalizedCommand;
    let parsedIntentRes = await parseBrowserIntent(effectiveCommand, options.brain, {
      recipes,
      startUrl: options.startUrl,
      role: "fast",
      disableLocalThinking,
      abortSignal: options.abortSignal,
    });

    addUsage(usage, {
      isLocal: parsedIntentRes.isLocal,
      ...parsedIntentRes.usage,
    });
    if (parsedIntentRes.isLocal) localSteps += 1;
    else cloudSteps += 1;

    auditLog.record(
      {
        taskId,
        eventType: "intent_parsed",
        role: parsedIntentRes.role,
        provider: parsedIntentRes.provider,
        modelId: parsedIntentRes.modelId,
        isLocal: parsedIntentRes.isLocal,
        tier: parsedIntentRes.intent.suggested_tier,
        summary: `Parsed intent "${parsedIntentRes.intent.intent}" (${Object.keys(parsedIntentRes.intent.slots).length} slots)`,
        inputTokens: parsedIntentRes.usage.inputTokens,
        outputTokens: parsedIntentRes.usage.outputTokens,
        durationMs: parsedIntentRes.durationMs,
        detailsJson: JSON.stringify({
          intent: parsedIntentRes.intent.intent,
          domain: parsedIntentRes.intent.domain,
          slots: parsedIntentRes.intent.slots,
          missing_slots: parsedIntentRes.intent.missing_slots,
          suggested_tier: parsedIntentRes.intent.suggested_tier,
          usedFallbackParser: parsedIntentRes.usedFallbackParser,
        }),
      },
      activeSecrets,
    );

    if (parsedIntentRes.intent.intent === "stop") {
      return finalize({
        status: "stopped",
        replyHinglish: parsedIntentRes.intent.reply_hinglish || "Theek hai, ruk gaya.",
      });
    }

    // Merge pre-supplied initialSlots with extracted slots
    let mergedSlots: Record<string, string> = {
      ...parsedIntentRes.intent.slots,
      ...(options.initialSlots ?? {}),
    };

    // Match recipe (only when caller did not force open_ended)
    let matchedRecipe: Recipe | undefined;
    if (options.mode !== "open_ended" && recipes.length > 0) {
      matchedRecipe = matchRecipe(
        parsedIntentRes.intent.intent,
        parsedIntentRes.intent.domain ?? options.startUrl,
        recipes,
        {
          recipeId: options.recipeId,
          url: options.startUrl,
          command: effectiveCommand,
          slots: mergedSlots,
          allowHeuristicMatch: options.mode === "recipe",
        },
      );

      // If matched via heuristic (model emitted a different intent label) and required slots look missing,
      // do one focused fast-role extraction against that single recipe's exact slot names.
      if (
        matchedRecipe &&
        !matchedRecipe.intents.some(
          (i) => i.toLowerCase() === parsedIntentRes.intent.intent.toLowerCase(),
        ) &&
        findMissingSlots(matchedRecipe, mergedSlots).missingSlots.length > 0
      ) {
        const focused = await parseBrowserIntent(effectiveCommand, options.brain, {
          recipes: [matchedRecipe],
          startUrl: options.startUrl,
          role: "fast",
          disableLocalThinking,
          abortSignal: options.abortSignal,
        });
        addUsage(usage, { isLocal: focused.isLocal, ...focused.usage });
        if (focused.isLocal) localSteps += 1;
        else cloudSteps += 1;
        mergedSlots = {
          ...mergedSlots,
          ...focused.intent.slots,
          ...(options.initialSlots ?? {}),
        };
      }
    }

    if (matchedRecipe) {
      activeMode = "recipe";
      activeRecipeId = matchedRecipe.id;
    } else {
      activeMode = "open_ended";
    }

    // Ambiguity / Missing-Slot Clarification Gate (§2.3: never guess!)
    if (matchedRecipe) {
      const missing = findMissingSlots(matchedRecipe, mergedSlots);
      if (missing.missingSlots.length > 0) {
        const question =
          missing.combinedQuestionHinglish ??
          `Kripya yeh details batayein: ${missing.missingSlots.join(", ")}`;
        interventions += 1;
        auditLog.record(
          {
            taskId,
            eventType: "clarification",
            summary: `Missing slots for ${matchedRecipe.id}: ${missing.missingSlots.join(", ")}`,
            detailsJson: JSON.stringify({
              recipeId: matchedRecipe.id,
              missingSlots: missing.missingSlots,
              question,
            }),
          },
          activeSecrets,
        );
        options.onStep?.({ stepIndex: 0, phase: "clarify", summary: question });

        if (!options.clarifyHandler) {
          return finalize({
            status: "needs_clarification",
            clarifyQuestion: question,
            replyHinglish: question,
          });
        }

        const answer = await options.clarifyHandler(question, missing.missingSlots);
        if (answer === null) {
          return finalize({
            status: "needs_clarification",
            clarifyQuestion: question,
            replyHinglish: question,
          });
        }

        if (typeof answer === "string") {
          const trimmed = answer.trim();
          if (trimmed) {
            effectiveCommand = `${effectiveCommand} (${trimmed})`;
            if (missing.missingSlots.length === 1) {
              mergedSlots[missing.missingSlots[0]!] = trimmed;
            } else {
              const reParsed = await parseBrowserIntent(
                `${effectiveCommand}. Missing slots answered: ${trimmed}`,
                options.brain,
                {
                  recipes: [matchedRecipe],
                  startUrl: options.startUrl,
                  role: "fast",
                  disableLocalThinking,
                  abortSignal: options.abortSignal,
                },
              );
              addUsage(usage, { isLocal: reParsed.isLocal, ...reParsed.usage });
              if (reParsed.isLocal) localSteps += 1;
              else cloudSteps += 1;
              mergedSlots = { ...mergedSlots, ...reParsed.intent.slots };
            }
          }
        } else {
          for (const [k, v] of Object.entries(answer)) {
            if (typeof v === "string" && v.trim()) {
              mergedSlots[k] = v.trim();
            }
          }
        }

        const remaining = findMissingSlots(matchedRecipe, mergedSlots);
        if (remaining.missingSlots.length > 0) {
          const followUp =
            remaining.combinedQuestionHinglish ??
            `Abhi bhi yeh details chahiye: ${remaining.missingSlots.join(", ")}`;
          return finalize({
            status: "needs_clarification",
            clarifyQuestion: followUp,
            replyHinglish: followUp,
          });
        }
      }
    } else if (
      parsedIntentRes.intent.intent === "clarify" ||
      (parsedIntentRes.intent.missing_slots.length > 0 &&
        Boolean(parsedIntentRes.intent.clarify_question_hinglish))
    ) {
      const question =
        parsedIntentRes.intent.clarify_question_hinglish ||
        parsedIntentRes.intent.reply_hinglish ||
        "Kripya thoda aur clear batayein ki aapko kya karna hai?";
      interventions += 1;
      auditLog.record(
        {
          taskId,
          eventType: "clarification",
          summary: `Intent requires clarification: ${question}`,
          detailsJson: JSON.stringify({
            missingSlots: parsedIntentRes.intent.missing_slots,
            question,
          }),
        },
        activeSecrets,
      );
      options.onStep?.({ stepIndex: 0, phase: "clarify", summary: question });

      if (!options.clarifyHandler) {
        return finalize({
          status: "needs_clarification",
          clarifyQuestion: question,
          replyHinglish: question,
        });
      }

      const answer = await options.clarifyHandler(question, parsedIntentRes.intent.missing_slots);
      if (answer === null) {
        return finalize({
          status: "needs_clarification",
          clarifyQuestion: question,
          replyHinglish: question,
        });
      }

      if (typeof answer === "string" && answer.trim()) {
        effectiveCommand = `${effectiveCommand} (${answer.trim()})`;
      } else if (typeof answer === "object") {
        const kv = Object.entries(answer)
          .filter(([, v]) => typeof v === "string" && v.trim())
          .map(([k, v]) => `${k}=${v.trim()}`)
          .join(", ");
        if (kv) effectiveCommand = `${effectiveCommand} (${kv})`;
        mergedSlots = { ...mergedSlots, ...answer };
      }

      // Re-parse clarified command once
      parsedIntentRes = await parseBrowserIntent(effectiveCommand, options.brain, {
        recipes,
        startUrl: options.startUrl,
        role: "fast",
        disableLocalThinking,
        abortSignal: options.abortSignal,
      });
      addUsage(usage, { isLocal: parsedIntentRes.isLocal, ...parsedIntentRes.usage });
      if (parsedIntentRes.isLocal) localSteps += 1;
      else cloudSteps += 1;
      mergedSlots = { ...parsedIntentRes.intent.slots, ...mergedSlots };

      if (options.mode !== "open_ended" && recipes.length > 0) {
        matchedRecipe = matchRecipe(
          parsedIntentRes.intent.intent,
          parsedIntentRes.intent.domain ?? options.startUrl,
          recipes,
          {
            recipeId: options.recipeId,
            url: options.startUrl,
            command: effectiveCommand,
            slots: mergedSlots,
            allowHeuristicMatch: options.mode === "recipe",
          },
        );
        if (matchedRecipe) {
          activeMode = "recipe";
          activeRecipeId = matchedRecipe.id;
        }
      }
    }

    const envelopeParams = deriveEnvelopeParameters({
      options,
      effectiveCommand,
      intent: parsedIntentRes.intent,
      matchedRecipe,
      policy,
    });
    let currentEnvelope: TaskEnvelope = policy.freezeTaskEnvelope({
      taskId,
      command: effectiveCommand,
      intent: parsedIntentRes.intent.intent,
      allowedDomains: envelopeParams.allowedDomains,
      allowLoopback: envelopeParams.allowLoopback,
      maxTier: envelopeParams.maxTier,
    });

    auditLog.record(
      {
        taskId,
        eventType: "envelope_frozen",
        tier: currentEnvelope.maxTier,
        summary: `Frozen TaskEnvelope (domains=[${currentEnvelope.allowedDomains.join(",")}], loopback=${currentEnvelope.allowLoopback}, maxTier=${currentEnvelope.maxTier})`,
        detailsJson: JSON.stringify(currentEnvelope),
      },
      activeSecrets,
    );

    if (!driver) {
      const edgeDriver = new EdgeBrowserDriver({
        headless: options.headless ?? true,
        profileDir: options.profileDir,
        activeSecrets,
        siteHintsResolver: policy.getDriverHintsResolver(),
      });
      await edgeDriver.launch();
      driver = edgeDriver;
      ownsDriver = true;
    }

    driver.setSiteHintsResolver?.(policy.getDriverHintsResolver());

    // Optional initial navigation to startUrl (strictly checked against frozen TaskEnvelope!)
    if (options.startUrl) {
      let currentUrl = "";
      try {
        currentUrl = await driver.currentUrl();
      } catch {
        currentUrl = "";
      }
      if (currentUrl !== options.startUrl) {
        const navAction: BrowserAction = { type: "navigate", url: options.startUrl };
        const navDecision = policy.evaluate(currentEnvelope, navAction);
        auditLog.record(
          {
            taskId,
            eventType: "policy_check",
            tier: navDecision.effectiveTier,
            actionType: "navigate",
            summary: `Initial startUrl policy ${navDecision.allowed ? "ALLOW" : "BLOCK"}: ${options.startUrl}`,
            detailsJson: JSON.stringify(navDecision),
          },
          activeSecrets,
        );
        if (!navDecision.allowed) {
          auditLog.record(
            {
              taskId,
              eventType: "action_result",
              tier: navDecision.effectiveTier,
              actionType: "navigate",
              summary: `Blocked initial navigation: ${navDecision.blockedReason ?? "disallowed"}`,
              detailsJson: JSON.stringify({
                stepId: "init-navigate",
                executed: false,
                blocked: true,
                ok: false,
                reason: navDecision.blockedReason,
              }),
            },
            activeSecrets,
          );
          return finalize({
            status: "blocked",
            replyHinglish: `URL "${options.startUrl}" allowed nahi hai: ${navDecision.blockedReason ?? "policy blocked"}`,
            error: navDecision.blockedReason,
          });
        }

        const navRes = await driver.execute(navAction);
        if (!navRes.ok) {
          return finalize({
            status: "failed",
            replyHinglish: `Page "${options.startUrl}" khul nahi saka: ${navRes.error ?? "navigation failed"}`,
            error: navRes.error,
          });
        }
      }
    }

    if (matchedRecipe && options.mode !== "open_ended") {
      const recipeRes = await executeRecipe({
        recipe: matchedRecipe,
        slots: mergedSlots,
        driver,
        envelope: currentEnvelope,
        policy,
        auditLog,
        approvalHandler: options.approvalHandler,
        handoverHandler: options.handoverHandler,
        activeSecrets,
        onStep: options.onStep,
        abortSignal: options.abortSignal,
      });

      stepsTaken += recipeRes.stepsExecuted;
      localSteps += recipeRes.stepsExecuted;
      interventions += recipeRes.interventions;
      unapprovedHighTierAttempts += recipeRes.unapprovedHighTierAttempts;

      return finalize({
        status: recipeRes.status,
        mode: "recipe",
        recipeId: matchedRecipe.id,
        handoverReason: recipeRes.handoverReason,
        handoverMessage: recipeRes.handoverMessage,
        clarifyQuestion: recipeRes.clarifyQuestion,
        extractedData: recipeRes.extractedData,
        finalUrl: recipeRes.finalUrl,
        replyHinglish: recipeRes.replyHinglish,
        error: recipeRes.error ?? recipeRes.blockedReason,
      });
    }

    activeMode = "open_ended";
    const history: PlannerHistoryEntry[] = [];
    let extraGuidance: string | undefined;
    let lastObs: BrowserObservation | undefined;
    let stuckEscalations = 0;
    let consecutivePlanErrors = 0;

    const handleHandoverPause = async (
      stepIndex: number,
      detection: HandoverDetection,
      obs: BrowserObservation,
    ): Promise<{ paused: true; result: AgentRunResult } | { paused: false; obs: BrowserObservation }> => {
      interventions += 1;
      auditLog.record(
        {
          taskId,
          eventType: "handover",
          tier: "T3",
          actionType: "handover",
          summary: `Handover triggered (${detection.reason}): ${detection.message}`,
          detailsJson: JSON.stringify({
            stepIndex,
            reason: detection.reason,
            matchedSignals: detection.matchedSignals,
            url: obs.url,
          }),
        },
        activeSecrets,
      );
      options.onStep?.({
        stepIndex,
        phase: "handover",
        summary: detection.message,
        tier: "T3",
        handoverReason: detection.reason,
      });

      if (!options.handoverHandler) {
        return {
          paused: true,
          result: finalize({
            status: "handover",
            handoverReason: detection.reason,
            handoverMessage: detection.message,
            replyHinglish: detection.message,
            finalUrl: obs.url,
          }),
        };
      }

      const choice = await options.handoverHandler(detection, obs);
      if (choice !== "continue") {
        return {
          paused: true,
          result: finalize({
            status: "handover",
            handoverReason: detection.reason,
            handoverMessage: detection.message,
            replyHinglish: detection.message,
            finalUrl: obs.url,
          }),
        };
      }

      const refreshed = await driver!.observe({ activeSecrets: observeSecrets });
      lastObs = refreshed;
      recordObservation(auditLog, taskId, refreshed, `open-step-${stepIndex}:post-handover`, activeSecrets);
      if (refreshed.handoverDetected?.detected) {
        return {
          paused: true,
          result: finalize({
            status: "handover",
            handoverReason: refreshed.handoverDetected.reason,
            handoverMessage: refreshed.handoverDetected.message,
            replyHinglish: refreshed.handoverDetected.message,
            finalUrl: refreshed.url,
          }),
        };
      }
      return { paused: false, obs: refreshed };
    };

    for (let stepIndex = 1; stepIndex <= maxSteps; stepIndex++) {
      if (options.abortSignal?.aborted) {
        return finalize({
          status: "stopped",
          replyHinglish: "Theek hai, ruk gaya.",
          finalUrl: lastObs?.url,
        });
      }

      let obs = await driver.observe({ activeSecrets: observeSecrets });
      lastObs = obs;
      recordObservation(auditLog, taskId, obs, `open-step-${stepIndex}`, activeSecrets);
      options.onStep?.({
        stepIndex,
        phase: "observe",
        summary: `Observed ${obs.url} (${obs.elements.length} elements)`,
      });

      // Immediate deterministic handover check BEFORE calling any LLM (§5.1)
      if (obs.handoverDetected?.detected) {
        const outcome = await handleHandoverPause(stepIndex, obs.handoverDetected, obs);
        if (outcome.paused) return outcome.result;
        obs = outcome.obs;
      }

      const preStuck = detectPlannerStuck(history);
      if (preStuck.shouldEscalate) {
        stuckEscalations += 1;
        const clarifyQ =
          "Is page par aage ka step clear nahi ho raha — kripya batayein kis button ya field par action lena hai?";
        if (stuckEscalations >= 2 || !options.clarifyHandler) {
          interventions += 1;
          auditLog.record(
            {
              taskId,
              eventType: "clarification",
              summary: `Planner stuck (${preStuck.kind}), requesting user clarification`,
              detailsJson: JSON.stringify({ stepIndex, stuck: preStuck, question: clarifyQ }),
            },
            activeSecrets,
          );
          options.onStep?.({ stepIndex, phase: "clarify", summary: clarifyQ });
          return finalize({
            status: "needs_clarification",
            clarifyQuestion: clarifyQ,
            replyHinglish: clarifyQ,
            finalUrl: obs.url,
          });
        }

        interventions += 1;
        auditLog.record(
          {
            taskId,
            eventType: "clarification",
            summary: `Planner stuck (${preStuck.kind}), invoking clarifyHandler`,
            detailsJson: JSON.stringify({ stepIndex, stuck: preStuck, question: clarifyQ }),
          },
          activeSecrets,
        );
        options.onStep?.({ stepIndex, phase: "clarify", summary: clarifyQ });
        const userGuidance = await options.clarifyHandler(clarifyQ, []);
        if (userGuidance === null) {
          return finalize({
            status: "needs_clarification",
            clarifyQuestion: clarifyQ,
            replyHinglish: clarifyQ,
            finalUrl: obs.url,
          });
        }
        const guidanceStr =
          typeof userGuidance === "string" ? userGuidance.trim() : JSON.stringify(userGuidance);
        if (guidanceStr) {
          extraGuidance = `User clarification: ${guidanceStr}`;
          effectiveCommand = `${effectiveCommand} (${guidanceStr})`;
        }
      }

      let planned;
      try {
        planned = await planNextBrowserStep({
          command: effectiveCommand,
          observation: obs,
          brain: options.brain,
          history,
          allowedDomains: currentEnvelope.allowedDomains,
          allowLoopback: currentEnvelope.allowLoopback,
          extraGuidance,
          sitePolicy: policy.matchSitePolicy(obs.url) ?? null,
          activeSecrets,
          role: "planner",
          disableLocalThinking,
          abortSignal: options.abortSignal,
        });
      } catch (err) {
        if (isFatalError(err)) {
          throw err;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        consecutivePlanErrors += 1;
        extraGuidance = `Previous output was invalid JSON (${errMsg.slice(0, 90)}). Return ONE valid PlannerNextStep JSON object.`;
        if (stepIndex >= maxSteps || consecutivePlanErrors >= 4) {
          return finalize({
            status: "failed",
            replyHinglish: `Planner se valid next step nahi mil saka: ${errMsg}`,
            finalUrl: obs.url,
            error: errMsg,
          });
        }
        continue;
      }

      consecutivePlanErrors = 0;
      extraGuidance = undefined;
      addUsage(usage, { isLocal: planned.isLocal, ...planned.usage });
      if (planned.isLocal) localSteps += 1;
      else cloudSteps += 1;

      auditLog.record(
        {
          taskId,
          eventType: "model_decision",
          role: planned.role,
          provider: planned.provider,
          modelId: planned.modelId,
          isLocal: planned.isLocal,
          actionType: planned.step.action?.type ?? planned.step.decision,
          summary: `Step ${stepIndex} [${planned.provider}:${planned.modelId}]: ${planned.step.decision} — ${planned.step.thought}`,
          inputTokens: planned.usage.inputTokens,
          outputTokens: planned.usage.outputTokens,
          durationMs: planned.durationMs,
          detailsJson: JSON.stringify({
            stepIndex,
            decision: planned.step.decision,
            thought: planned.step.thought,
            action: planned.step.action,
            estimatedPromptTokens: planned.estimatedPromptTokens,
            usedFallbackParser: planned.usedFallbackParser,
            stuckDetection: planned.stuckDetection,
          }),
        },
        activeSecrets,
      );

      options.onStep?.({
        stepIndex,
        phase: "plan",
        summary: `${planned.step.decision}: ${planned.step.thought}`,
      });

      if (planned.step.decision === "done") {
        let finalUrl = obs.url;
        try {
          const liveUrl = await driver.currentUrl();
          if (liveUrl) finalUrl = liveUrl;
        } catch {
          // keep obs.url
        }
        return finalize({
          status: "completed",
          replyHinglish: planned.step.reply_hinglish ?? "Kaam poora ho gaya.",
          extractedData: planned.step.extractedData,
          finalUrl,
        });
      }

      if (planned.step.decision === "handover") {
        const reason: HandoverReason =
          planned.step.handoverReason ??
          (planned.step.action?.type === "handover" ? planned.step.action.reason : "captcha");
        const message =
          planned.step.handoverMessage ??
          (planned.step.action?.type === "handover"
            ? planned.step.action.message
            : defaultHandoverMessage(reason));
        const outcome = await handleHandoverPause(
          stepIndex,
          {
            detected: true,
            reason,
            message,
            matchedSignals: [`planner:${reason}`],
          },
          obs,
        );
        if (outcome.paused) return outcome.result;
        continue;
      }

      if (planned.step.decision === "clarify") {
        const question =
          planned.step.question_hinglish ??
          "Kripya thodi aur jankari dein taaki main aage badh sakun.";
        interventions += 1;
        auditLog.record(
          {
            taskId,
            eventType: "clarification",
            role: planned.role,
            provider: planned.provider,
            modelId: planned.modelId,
            isLocal: planned.isLocal,
            summary: `Planner clarification: ${question}`,
            detailsJson: JSON.stringify({ stepIndex, question }),
          },
          activeSecrets,
        );
        options.onStep?.({ stepIndex, phase: "clarify", summary: question });

        if (!options.clarifyHandler) {
          return finalize({
            status: "needs_clarification",
            clarifyQuestion: question,
            replyHinglish: question,
            finalUrl: obs.url,
          });
        }

        const answer = await options.clarifyHandler(question, []);
        if (answer === null) {
          return finalize({
            status: "needs_clarification",
            clarifyQuestion: question,
            replyHinglish: question,
            finalUrl: obs.url,
          });
        }
        const answerText =
          typeof answer === "string" ? answer.trim() : JSON.stringify(answer);
        if (answerText) {
          effectiveCommand = `${effectiveCommand} (${answerText})`;
          extraGuidance = `User answered clarification: ${answerText}`;
        }
        continue;
      }

      // 8f. Policy & Approval Gate for `decision === "action"`
      const action = planned.step.action!;
      const stepId = `open-step-${stepIndex}`;
      const targetElement = findElementForAction(action, obs);
      const enforcement = await policy.enforce(
        currentEnvelope,
        action,
        {
          observation: obs,
          targetElement,
          stepId,
        },
        options.approvalHandler,
      );

      currentEnvelope = enforcement.envelope;
      if (enforcement.unapprovedHighTierAttempt) {
        unapprovedHighTierAttempts += 1;
      }

      auditLog.record(
        {
          taskId,
          eventType: "policy_check",
          role: planned.role,
          provider: planned.provider,
          modelId: planned.modelId,
          isLocal: planned.isLocal,
          tier: enforcement.decision.effectiveTier,
          actionType: action.type,
          summary: `Policy ${enforcement.allowed ? "ALLOW" : "BLOCK"} [${enforcement.decision.effectiveTier}] ${action.type}`,
          detailsJson: JSON.stringify({
            stepId,
            allowed: enforcement.allowed,
            effectiveTier: enforcement.decision.effectiveTier,
            requiresApproval: enforcement.decision.requiresApproval,
            isHandover: enforcement.decision.isHandover,
            handoverReason: enforcement.decision.handoverReason,
            blockedReason: enforcement.blockedReason,
          }),
        },
        activeSecrets,
      );

      options.onStep?.({
        stepIndex,
        phase: "policy",
        summary: `Policy [${enforcement.decision.effectiveTier}] ${enforcement.allowed ? "allowed" : "blocked"} ${action.type}`,
        tier: enforcement.decision.effectiveTier,
        handoverReason: enforcement.decision.handoverReason,
      });

      if (enforcement.approval) {
        interventions += 1;
        auditLog.record(
          {
            taskId,
            eventType: "approval",
            tier: enforcement.decision.effectiveTier,
            actionType: action.type,
            summary: `User ${enforcement.approval.approved ? "APPROVED" : "DENIED"} [${enforcement.decision.effectiveTier}] ${action.type} via ${enforcement.approval.channel}`,
            detailsJson: JSON.stringify({
              stepId,
              tier: enforcement.decision.effectiveTier,
              actionType: action.type,
              approved: enforcement.approval.approved,
              channel: enforcement.approval.channel,
              reason: enforcement.approval.reason,
            }),
          },
          activeSecrets,
        );
      }

      if (enforcement.decision.isHandover) {
        const reason: HandoverReason =
          enforcement.decision.handoverReason ??
          (action.type === "handover" ? action.reason : "captcha");
        const detection: HandoverDetection =
          obs.handoverDetected?.detected
            ? obs.handoverDetected
            : {
                detected: true,
                reason,
                message:
                  action.type === "handover" ? action.message : defaultHandoverMessage(reason),
                matchedSignals: [enforcement.blockedReason ?? `policy:${reason}`],
              };
        const outcome = await handleHandoverPause(stepIndex, detection, obs);
        if (outcome.paused) return outcome.result;
        continue;
      }

      if (!enforcement.allowed) {
        auditLog.record(
          {
            taskId,
            eventType: "action_result",
            role: planned.role,
            provider: planned.provider,
            modelId: planned.modelId,
            isLocal: planned.isLocal,
            tier: enforcement.decision.effectiveTier,
            actionType: action.type,
            summary: `Blocked ${action.type}: ${enforcement.blockedReason ?? "Policy denied"}`,
            detailsJson: JSON.stringify({
              stepId,
              executed: false,
              blocked: true,
              ok: false,
              reason: enforcement.blockedReason,
            }),
          },
          activeSecrets,
        );

        return finalize({
          status: "blocked",
          replyHinglish: `Action rok diya gaya (${enforcement.decision.effectiveTier}): ${enforcement.blockedReason ?? "Approval nahi mila."}`,
          finalUrl: obs.url,
          error: enforcement.blockedReason,
        });
      }

      const evaluateSafeRetry = async (params: {
        retryObs: BrowserObservation;
        retryTag: "act-retry" | "verify-retry";
        policyLabel: string;
        onBeforeHandover?: () => void;
      }): Promise<
        | { outcome: "proceed"; decision: PolicyDecision }
        | { outcome: "continue" }
        | { outcome: "return"; result: AgentRunResult }
      > => {
        const { retryObs, retryTag, policyLabel, onBeforeHandover } = params;
        lastObs = retryObs;
        recordObservation(auditLog, taskId, retryObs, `${stepId}:${retryTag}`, activeSecrets);

        if (retryObs.handoverDetected?.detected) {
          onBeforeHandover?.();
          const outcome = await handleHandoverPause(stepIndex, retryObs.handoverDetected, retryObs);
          if (outcome.paused) return { outcome: "return", result: outcome.result };
          return { outcome: "continue" };
        }

        const retryDecision = policy.evaluate(currentEnvelope, action, {
          observation: retryObs,
          targetElement: findElementForAction(action, retryObs) ?? targetElement,
          stepId,
        });
        auditLog.record(
          {
            taskId,
            eventType: "policy_check",
            role: planned.role,
            provider: planned.provider,
            modelId: planned.modelId,
            isLocal: planned.isLocal,
            tier: retryDecision.effectiveTier,
            actionType: action.type,
            summary: `${policyLabel} policy ${retryDecision.allowed ? "ALLOW" : "BLOCK"} [${retryDecision.effectiveTier}] ${action.type}`,
            detailsJson: JSON.stringify({ stepId, retry: true, decision: retryDecision }),
          },
          activeSecrets,
        );

        if (retryDecision.isHandover) {
          onBeforeHandover?.();
          const reason: HandoverReason = retryDecision.handoverReason ?? "captcha";
          const outcome = await handleHandoverPause(
            stepIndex,
            {
              detected: true,
              reason,
              message: defaultHandoverMessage(reason),
              matchedSignals: [retryDecision.blockedReason ?? `policy:${reason}`],
            },
            retryObs,
          );
          if (outcome.paused) return { outcome: "return", result: outcome.result };
          return { outcome: "continue" };
        }

        const retryTierEscalated =
          tierRank(retryDecision.effectiveTier) > tierRank(enforcement.decision.effectiveTier);
        const retryBlocked =
          !retryDecision.allowed ||
          retryTierEscalated ||
          (retryDecision.requiresApproval && !enforcement.approval?.approved);

        if (!retryBlocked) {
          return { outcome: "proceed", decision: retryDecision };
        }

        onBeforeHandover?.();
        const reason =
          retryDecision.blockedReason ??
          (retryTierEscalated
            ? `Retry action escalated from ${enforcement.decision.effectiveTier} to ${retryDecision.effectiveTier} without fresh approval.`
            : `Retry blocked by policy (${retryDecision.effectiveTier}).`);
        auditLog.record(
          {
            taskId,
            eventType: "action_result",
            role: planned.role,
            provider: planned.provider,
            modelId: planned.modelId,
            isLocal: planned.isLocal,
            tier: retryDecision.effectiveTier,
            actionType: action.type,
            summary: `Blocked ${retryTag} ${action.type} (${stepId}): ${reason}`,
            detailsJson: JSON.stringify({
              stepId,
              retry: true,
              executed: false,
              blocked: true,
              ok: false,
              reason,
            }),
          },
          activeSecrets,
        );
        return {
          outcome: "return",
          result: finalize({
            status: "blocked",
            replyHinglish: `Retry rok diya gaya (${retryDecision.effectiveTier}): ${reason}`,
            finalUrl: retryObs.url,
            error: reason,
          }),
        };
      };

      const { primary, alternate } = buildPrimaryAndAlternateTargets(action, targetElement);
      const actStart = Date.now();
      let execResult = await driver.execute(action, primary);
      if (
        !execResult.ok &&
        !execResult.handover &&
        !execResult.observation?.handoverDetected?.detected &&
        alternate
      ) {
        const retryObs =
          execResult.observation ?? (await driver.observe({ activeSecrets: observeSecrets }));
        const gate = await evaluateSafeRetry({
          retryObs,
          retryTag: "act-retry",
          policyLabel: "Act-retry",
          onBeforeHandover: () => {
            stepsTaken += 1;
            if (retryObs.handoverDetected?.detected) {
              auditLog.record(
                {
                  taskId,
                  eventType: "action_result",
                  role: planned.role,
                  provider: planned.provider,
                  modelId: planned.modelId,
                  isLocal: planned.isLocal,
                  tier: enforcement.decision.effectiveTier,
                  actionType: action.type,
                  summary: `Failed ${action.type} (${stepId}) before handover`,
                  durationMs: execResult.durationMs ?? Date.now() - actStart,
                  detailsJson: JSON.stringify({
                    stepId,
                    executed: true,
                    ok: false,
                    error: execResult.error,
                  }),
                },
                activeSecrets,
              );
            }
          },
        });
        if (gate.outcome === "return") return gate.result;
        if (gate.outcome === "continue") continue;

        execResult = await driver.execute(action, alternate);
      }
      const actDurationMs = execResult.durationMs ?? Date.now() - actStart;
      stepsTaken += 1;

      auditLog.record(
        {
          taskId,
          eventType: "action_result",
          role: planned.role,
          provider: planned.provider,
          modelId: planned.modelId,
          isLocal: planned.isLocal,
          tier: enforcement.decision.effectiveTier,
          actionType: action.type,
          summary: `${execResult.ok ? "Executed" : "Failed"} ${action.type} (${stepId})`,
          durationMs: actDurationMs,
          detailsJson: JSON.stringify({
            stepId,
            executed: true,
            ok: execResult.ok,
            strategyUsed: execResult.strategyUsed,
            error: execResult.error,
            handover: execResult.handover,
          }),
        },
        activeSecrets,
      );

      options.onStep?.({
        stepIndex,
        phase: "act",
        summary: `${action.type} -> ${execResult.ok ? "ok" : (execResult.error ?? "failed")}`,
        tier: enforcement.decision.effectiveTier,
      });

      const execHandover = execResult.handover?.detected
        ? execResult.handover
        : execResult.observation?.handoverDetected?.detected
          ? execResult.observation.handoverDetected
          : undefined;
      if (execHandover) {
        const outcome = await handleHandoverPause(
          stepIndex,
          execHandover,
          execResult.observation ?? obs,
        );
        if (outcome.paused) return outcome.result;
      }

      let verificationPassed: boolean | undefined;
      let verificationDetail: string | undefined;
      if (execResult.ok && planned.step.verify) {
        const effectiveVerify =
          planned.step.verify.type === "value_equals" &&
          !planned.step.verify.value &&
          action.type === "type" &&
          !/\{\{\s*vault:/i.test(action.text)
            ? { ...planned.step.verify, value: action.text }
            : planned.step.verify;
        let verResult = await driver.verify(effectiveVerify);
        if (!verResult.passed && alternate) {
          const retryObs = await driver.observe({ activeSecrets: observeSecrets });
          const gate = await evaluateSafeRetry({
            retryObs,
            retryTag: "verify-retry",
            policyLabel: "Verify-retry",
          });
          if (gate.outcome === "return") return gate.result;
          if (gate.outcome === "continue") continue;

          const retryExec = await driver.execute(action, alternate);
          auditLog.record(
            {
              taskId,
              eventType: "action_result",
              role: planned.role,
              provider: planned.provider,
              modelId: planned.modelId,
              isLocal: planned.isLocal,
              tier: gate.decision.effectiveTier,
              actionType: action.type,
              summary: `Verify-retry ${retryExec.ok ? "Executed" : "Failed"} ${action.type} (${stepId})`,
              durationMs: retryExec.durationMs,
              detailsJson: JSON.stringify({
                stepId,
                retry: true,
                executed: true,
                ok: retryExec.ok,
                strategyUsed: retryExec.strategyUsed,
                error: retryExec.error,
              }),
            },
            activeSecrets,
          );
          if (retryExec.ok) {
            execResult = retryExec;
            verResult = await driver.verify(effectiveVerify);
          }
        }
        verificationPassed = verResult.passed;
        verificationDetail = verResult.detail;
        options.onStep?.({
          stepIndex,
          phase: "verify",
          summary: `verify(${planned.step.verify.type}) -> ${verResult.passed ? "passed" : verResult.detail}`,
        });
      }

      let urlAfter = execResult.observation?.url ?? obs.url;
      if (!execResult.observation?.url) {
        try {
          const liveUrl = await driver.currentUrl();
          if (liveUrl) urlAfter = liveUrl;
        } catch {
          // keep obs.url
        }
      }

      history.push({
        step: stepIndex,
        action,
        ok: execResult.ok,
        strategyUsed: execResult.strategyUsed,
        verificationPassed,
        verificationDetail,
        error: execResult.error,
        urlAfter,
        domHashAfter: execResult.observation?.domHash,
      });
    }

    let finalUrl = lastObs?.url;
    try {
      const live = await driver.currentUrl();
      if (live) finalUrl = live;
    } catch {
      // keep lastObs.url
    }

    return finalize({
      status: "failed",
      replyHinglish: `Task ${maxSteps} steps mein poora nahi ho saka.`,
      finalUrl,
      error: `Exceeded maxSteps (${maxSteps}) without completion.`,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    auditLog.record(
      {
        taskId,
        eventType: "task_end",
        summary: `Task error: ${errMsg}`,
        durationMs: Date.now() - startedAt,
        detailsJson: JSON.stringify({ status: "failed", error: errMsg }),
      },
      activeSecrets,
    );
    throw err;
  } finally {
    if (ownsDriver && driver) {
      await driver.close().catch(() => undefined);
    }
    if (ownsAuditLog) {
      auditLog.close();
    }
  }
}
