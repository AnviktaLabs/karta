import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ActionSchema,
  isStrictLoopbackHostname,
  RecipeSchema,
  type AgentStepEvent,
  type ApprovalHandler,
  type BrowserDriver,
  type BrowserObservation,
  type DomElement,
  type HandoverDetection,
  type HandoverHandler,
  type HandoverReason,
  type KartaAction,
  type Recipe,
  type RecipeAction,
  type RecipeStep,
  type StepVerification,
  type TargetSelector,
  type TaskEnvelope,
} from "@anvikta-labs/karta-shared";
import type { AuditLog } from "./audit-log.js";
import {
  defaultPolicyEngine,
  PolicyEngine,
  tierRank,
  type ActiveSecretsInput,
} from "./policy.js";

const FORBIDDEN_SLOT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PLACEHOLDER_REGEX = /\{\{\s*([^}]+?)\s*\}\}/g;

export class UnresolvedSlotError extends Error {
  readonly missingKey: string;

  constructor(missingKey: string, template: string) {
    super(`Unresolved recipe placeholder "{{${missingKey}}}" in template "${template}".`);
    this.name = "UnresolvedSlotError";
    this.missingKey = missingKey;
  }
}

export interface MissingSlotsResult {
  missingSlots: string[];
  questions: Record<string, string>;
  combinedQuestionHinglish?: string;
}

export interface MatchRecipeOptions {
  recipeId?: string;
  url?: string;
  command?: string;
  slots?: Readonly<Record<string, string>>;
  allowHeuristicMatch?: boolean;
}

export interface ExecuteRecipeOptions {
  recipe: Recipe;
  slots: Readonly<Record<string, string>>;
  driver: BrowserDriver;
  envelope: TaskEnvelope;
  policy?: PolicyEngine;
  auditLog?: AuditLog;
  approvalHandler?: ApprovalHandler;
  handoverHandler?: HandoverHandler;
  activeSecrets?: ActiveSecretsInput;
  onStep?: (event: AgentStepEvent) => void;
  abortSignal?: AbortSignal;
}

export interface RecipeExecutionResult {
  status: "completed" | "handover" | "needs_clarification" | "blocked" | "stopped" | "failed";
  recipeId: string;
  envelope: TaskEnvelope;
  stepsExecuted: number;
  retriesUsed: number;
  interventions: number;
  unapprovedHighTierAttempts: number;
  missingSlots?: string[];
  clarifyQuestion?: string;
  handover?: HandoverDetection;
  handoverReason?: HandoverReason;
  handoverMessage?: string;
  blockedReason?: string;
  error?: string;
  extractedData: Record<string, unknown>;
  finalUrl?: string;
  lastObservation?: BrowserObservation;
  replyHinglish: string;
}

export const SUPPORTED_PORTAL_NAMES = [
  "irctc",
  "gst",
  "digilocker",
  "umang",
  "parivahan",
] as const;

export type PortalName = (typeof SUPPORTED_PORTAL_NAMES)[number];

export interface LoadRecipesFromDirOptions {
  ignoreMissingDir?: boolean;
  recursive?: boolean;
  rejectDuplicateIds?: boolean;
}

export interface LoadPortalRecipesOptions {
  portalsDir?: string;
  ignoreMissingDir?: boolean;
}

export interface LoadAllBuiltinRecipesOptions {
  recipesRootDir?: string;
  ignoreMissingDir?: boolean;
}

/**
 * Resolves the default `karta/recipes` root directory relative to this module
 * (works both under tsx/Vitest from `src/` and compiled `dist/`).
 */
export function getDefaultRecipesRootDir(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(moduleDir, "../../../recipes");
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  return path.resolve(process.cwd(), "recipes");
}

/**
 * Resolves the default `karta/recipes/browser` directory relative to this module
 * (works both under tsx/Vitest from `src/` and compiled `dist/`).
 */
export function getDefaultBrowserRecipesDir(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(moduleDir, "../../../recipes/browser");
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  return path.resolve(process.cwd(), "recipes/browser");
}

function assertValidPortalName(portal: string): PortalName {
  if (!(SUPPORTED_PORTAL_NAMES as readonly string[]).includes(portal)) {
    throw new Error(
      `Unsupported portal "${portal}". Expected one of: ${SUPPORTED_PORTAL_NAMES.join(", ")}.`,
    );
  }
  return portal as PortalName;
}

/**
 * Resolves the default `karta/recipes/portals` directory (or a specific portal subdirectory)
 * relative to this module (works both under tsx/Vitest from `src/` and compiled `dist/`).
 */
export function getDefaultPortalRecipesDir(portal?: PortalName): string {
  const validatedPortal = portal !== undefined ? assertValidPortalName(portal) : undefined;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(moduleDir, "../../../recipes/portals");
  const baseDir = fs.existsSync(candidate)
    ? candidate
    : path.resolve(process.cwd(), "recipes/portals");
  return validatedPortal ? path.join(baseDir, validatedPortal) : baseDir;
}

/** Loads and strictly Zod-validates a single recipe JSON file. */
export function loadRecipeFile(filePath: string): Recipe {
  const raw = fs.readFileSync(filePath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in recipe "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const result = RecipeSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new Error(
      `Recipe schema validation failed for "${filePath}": ${result.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return result.data;
}

function collectRecipeJsonFiles(rootDir: string, recursive: boolean): string[] {
  const collected: string[] = [];

  const walk = (currentDir: string): void => {
    const entries = fs
      .readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name, "en"));

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
        collected.push(fullPath);
      } else if (recursive && entry.isDirectory()) {
        walk(fullPath);
      }
    }
  };

  walk(rootDir);

  return collected.sort((a, b) => {
    const relA = path.relative(rootDir, a).split(path.sep).join("/");
    const relB = path.relative(rootDir, b).split(path.sep).join("/");
    return relA.localeCompare(relB, "en");
  });
}

function loadRecipeFilesWithDuplicateCheck(
  filePaths: readonly string[],
  rejectDuplicateIds: boolean,
): Recipe[] {
  const recipes: Recipe[] = [];
  const seenIds = new Map<string, string>();

  for (const filePath of filePaths) {
    const recipe = loadRecipeFile(filePath);
    if (rejectDuplicateIds) {
      const existingPath = seenIds.get(recipe.id);
      if (existingPath) {
        throw new Error(
          `Duplicate recipe id "${recipe.id}" found in "${filePath}" (already defined in "${existingPath}").`,
        );
      }
      seenIds.set(recipe.id, filePath);
    }
    recipes.push(recipe);
  }

  return recipes;
}

/**
 * Loads and Zod-validates all `*.json` browser recipes from a directory (sorted deterministically).
 * Pass `{ recursive: true }` to traverse nested subdirectories.
 */
export function loadRecipesFromDir(
  dirPath?: string,
  options?: LoadRecipesFromDirOptions,
): Recipe[] {
  const targetDir = dirPath ? path.resolve(dirPath) : getDefaultBrowserRecipesDir();
  if (!fs.existsSync(targetDir)) {
    if (!dirPath || options?.ignoreMissingDir) {
      return [];
    }
    throw new Error(`Recipes directory does not exist: "${targetDir}".`);
  }

  const recursive = options?.recursive ?? false;
  const rejectDuplicateIds = options?.rejectDuplicateIds ?? true;
  const files = collectRecipeJsonFiles(targetDir, recursive);
  return loadRecipeFilesWithDuplicateCheck(files, rejectDuplicateIds);
}

/**
 * Loads and Zod-validates portal recipes from `recipes/portals/` (all 5 Indian portals,
 * or a single portal subdirectory when `portal` is specified) with duplicate-ID detection
 * and deterministic sorting.
 */
export function loadPortalRecipes(
  portal?: PortalName,
  options?: LoadPortalRecipesOptions,
): Recipe[] {
  const validatedPortal = portal !== undefined ? assertValidPortalName(portal) : undefined;
  const basePortalsDir = options?.portalsDir
    ? path.resolve(options.portalsDir)
    : getDefaultPortalRecipesDir();
  const targetDir = validatedPortal ? path.join(basePortalsDir, validatedPortal) : basePortalsDir;

  if (!fs.existsSync(targetDir)) {
    if (options?.ignoreMissingDir) {
      return [];
    }
    throw new Error(`Portal recipes directory does not exist: "${targetDir}".`);
  }

  const files = collectRecipeJsonFiles(targetDir, true);
  return loadRecipeFilesWithDuplicateCheck(files, true);
}

/**
 * Recursively loads and Zod-validates all built-in recipes (`recipes/browser/*.json` and
 * `recipes/portals/**\/*.json`) with global duplicate-ID detection and deterministic sorting.
 */
export function loadAllBuiltinRecipes(options?: LoadAllBuiltinRecipesOptions): Recipe[] {
  const rootDir = options?.recipesRootDir
    ? path.resolve(options.recipesRootDir)
    : getDefaultRecipesRootDir();

  if (!fs.existsSync(rootDir)) {
    if (options?.ignoreMissingDir) {
      return [];
    }
    throw new Error(`Recipes root directory does not exist: "${rootDir}".`);
  }

  const browserDir = path.join(rootDir, "browser");
  const portalsDir = path.join(rootDir, "portals");
  const collected: string[] = [];

  if (fs.existsSync(browserDir)) {
    collected.push(...collectRecipeJsonFiles(browserDir, false));
  }
  if (fs.existsSync(portalsDir)) {
    collected.push(...collectRecipeJsonFiles(portalsDir, true));
  }

  collected.sort((a, b) => {
    const relA = path.relative(rootDir, a).split(path.sep).join("/");
    const relB = path.relative(rootDir, b).split(path.sep).join("/");
    return relA.localeCompare(relB, "en");
  });

  return loadRecipeFilesWithDuplicateCheck(collected, true);
}

function extractHostnameAndPath(domainOrUrl?: string): { hostname?: string; pathname?: string } {
  const raw = domainOrUrl?.trim();
  if (!raw) return {};
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      return {
        hostname: parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, ""),
        pathname: parsed.pathname.toLowerCase(),
      };
    } catch {
      return {};
    }
  }
  const stripped = raw.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const hostOnly = stripped.includes("/") ? stripped.slice(0, stripped.indexOf("/")) : stripped;
  const pathOnly = stripped.includes("/") ? stripped.slice(stripped.indexOf("/")) : undefined;
  return {
    hostname: hostOnly.includes(":") && hostOnly.indexOf(":") === hostOnly.lastIndexOf(":")
      ? hostOnly.slice(0, hostOnly.indexOf(":"))
      : hostOnly,
    pathname: pathOnly,
  };
}

function domainMatchesRecipe(hostname: string | undefined, recipeDomains: readonly string[]): boolean {
  if (!hostname || recipeDomains.length === 0) return true;
  const hostIsLoopback = isStrictLoopbackHostname(hostname);

  return recipeDomains.some((raw) => {
    const pattern = raw.trim().toLowerCase().replace(/\.$/, "");
    if (!pattern) return false;
    if (pattern.startsWith("*.")) {
      const base = pattern.slice(2);
      return hostname === base || hostname.endsWith(`.${base}`);
    }
    if (hostIsLoopback && isStrictLoopbackHostname(pattern)) {
      return true;
    }
    return hostname === pattern;
  });
}

/**
 * Selects the best matching recipe for a parsed intent and target domain/URL.
 * Returns `undefined` if no recipe genuinely matches (preventing false recipe hits on open-ended tasks).
 */
export function matchRecipe(
  intent: string,
  domain: string | undefined,
  recipes: readonly Recipe[],
  options: MatchRecipeOptions = {},
): Recipe | undefined {
  if (recipes.length === 0) return undefined;

  if (options.recipeId) {
    const byId = recipes.find((r) => r.id === options.recipeId);
    if (byId) return byId;
  }

  const normalizedIntent = intent.trim().toLowerCase();
  const domainInfo = extractHostnameAndPath(domain);
  const urlInfo = extractHostnameAndPath(options.url);
  const hostname = urlInfo.hostname ?? domainInfo.hostname;
  const pathname = urlInfo.pathname ?? domainInfo.pathname;
  const commandLower = options.command?.toLowerCase() ?? "";

  let bestRecipe: Recipe | undefined;
  let bestScore = 0;

  for (const recipe of recipes) {
    if (!domainMatchesRecipe(hostname, recipe.domains)) {
      continue;
    }

    let score = 0;
    const exactIntentMatch =
      normalizedIntent.length > 0 &&
      recipe.intents.some((i) => i.trim().toLowerCase() === normalizedIntent);

    if (exactIntentMatch) {
      score += 100;
    }

    if (!exactIntentMatch && !options.allowHeuristicMatch) {
      continue;
    }

    if (hostname && recipe.domains.length > 0) {
      score += 15;
    }

    // Disambiguate recipes sharing a domain (e.g. 127.0.0.1 loopback testbed).
    if (pathname) {
      const idAndDesc = `${recipe.id} ${recipe.name} ${recipe.description}`.toLowerCase();
      if (pathname.includes("/forms/feedback") && idAndDesc.includes("feedback")) score += 45;
      if (pathname.includes("/forms/leave") && idAndDesc.includes("leave")) score += 45;
      if (pathname.includes("/forms/register") && idAndDesc.includes("register")) score += 45;
      if (pathname.includes("/portal/irctc") && idAndDesc.includes("irctc")) score += 45;
      if (pathname.includes("/portal/gst") && idAndDesc.includes("gst")) score += 45;
      if (pathname.includes("/portal/digilocker") && idAndDesc.includes("digilocker")) score += 45;
      if (pathname.includes("/portal/umang") && idAndDesc.includes("umang")) score += 45;
      if (pathname.includes("/portal/parivahan") && idAndDesc.includes("parivahan")) score += 45;
      if (pathname.includes("/portal/irctc/book") && idAndDesc.includes("book")) score += 35;
      if (pathname.includes("/portal/gst/gstr1") && idAndDesc.includes("gstr1")) score += 35;
      if (pathname.includes("/portal/gst/eway") && idAndDesc.includes("eway")) score += 35;
      if (pathname.includes("/portal/digilocker/pull") && idAndDesc.includes("pull")) score += 35;
      if (pathname.includes("/portal/umang/epfo") && idAndDesc.includes("epfo")) score += 35;
      if (pathname.includes("/portal/umang/grievance") && idAndDesc.includes("grievance")) score += 35;
      if (pathname.includes("/portal/parivahan/vahan") && idAndDesc.includes("vahan")) score += 35;
      if (pathname.includes("/portal/parivahan/sarathi") && idAndDesc.includes("sarathi")) score += 35;
      if (pathname.includes("/portal/parivahan/echallan") && idAndDesc.includes("echallan")) score += 35;
      if (pathname.includes("/shop") && idAndDesc.includes("shop")) score += 35;
      if (pathname.includes("/search") && idAndDesc.includes("search")) score += 35;
    }

    if (commandLower) {
      const idLower = recipe.id.toLowerCase();
      if (/\b(book|ticket\s*book|reserve)\b/i.test(commandLower) && idLower.includes("book")) {
        score += 30;
      }
      if (/\b(price|daam|kimat|cost|rate|specs?)\b/i.test(commandLower) && idLower.includes("price")) {
        score += 30;
      }
      if (/\b(filter|under|neeche|kam|below|max)\b/i.test(commandLower) && idLower.includes("filter")) {
        score += 30;
      }
      if (/\b(gstr-?1|return\s*file|gstr1)\b/i.test(commandLower) && idLower.includes("gstr1")) {
        score += 30;
      }
      if (/\b(e-?way|eway\s*bill)\b/i.test(commandLower) && idLower.includes("eway")) {
        score += 30;
      }
      if (/\b(pull|consent|share\s*doc|fetch\s*doc)\b/i.test(commandLower) && idLower.includes("pull")) {
        score += 30;
      }
      if (/\b(epfo|passbook|uan|pf\s*claim)\b/i.test(commandLower) && idLower.includes("epfo")) {
        score += 30;
      }
      if (/\b(grievance|cpgrams|shikayat|complaint)\b/i.test(commandLower) && idLower.includes("grievance")) {
        score += 30;
      }
      if (/\b(renew|renewal|address\s*change)\b/i.test(commandLower) && idLower.includes("renewal")) {
        score += 30;
      }
      if (/\b(pay|settle|bhugtan|payment)\b/i.test(commandLower) && idLower.includes("pay")) {
        score += 30;
      }
    }

    if (options.slots) {
      for (const reqSlot of recipe.requiredSlots) {
        if (Object.hasOwn(options.slots, reqSlot) && options.slots[reqSlot]?.trim()) {
          score += 8;
        }
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestRecipe = recipe;
    }
  }

  // Require at least an exact intent match (100+) or strong heuristic match (65+) when allowed.
  const threshold = options.allowHeuristicMatch ? 65 : 100;
  return bestScore >= threshold ? bestRecipe : undefined;
}

/**
 * Checks required recipe slots and returns Hinglish clarifying questions for any missing slots (§2.3).
 */
export function findMissingSlots(
  recipe: Recipe,
  slots: Readonly<Record<string, string>>,
): MissingSlotsResult {
  const missingSlots: string[] = [];
  const questions: Record<string, string> = {};

  for (const slot of recipe.requiredSlots) {
    const rawVal = Object.hasOwn(slots, slot) ? slots[slot] : undefined;
    if (rawVal === undefined || String(rawVal).trim() === "") {
      missingSlots.push(slot);
      questions[slot] =
        recipe.clarifyQuestions?.[slot] ??
        `Kripya "${slot}" batayein taaki main "${recipe.name}" poora kar sakoon?`;
    }
  }

  if (missingSlots.length === 0) {
    return { missingSlots, questions };
  }

  const combinedQuestionHinglish =
    missingSlots.length === 1
      ? questions[missingSlots[0]!]
      : `Aage badhne se pehle kripya yeh details batayein:\n${missingSlots
          .map((slot, i) => `${i + 1}. ${questions[slot]}`)
          .join("\n")}`;

  return {
    missingSlots,
    questions,
    combinedQuestionHinglish,
  };
}

/**
 * Safely substitutes `{{slot}}` placeholders without eval or prototype traversal.
 * Rejects unresolved placeholders by throwing `UnresolvedSlotError`.
 */
export function interpolateTemplate(
  template: string,
  slots: Readonly<Record<string, string>>,
  options?: { allowVaultPlaceholders?: boolean },
): string {
  if (!template.includes("{{")) {
    return template;
  }

  return template.replace(PLACEHOLDER_REGEX, (fullMatch, rawKey: string) => {
    const key = rawKey.trim();
    if (!key || FORBIDDEN_SLOT_KEYS.has(key)) {
      throw new UnresolvedSlotError(key || "<empty>", template);
    }

    if (key.toLowerCase().startsWith("vault:")) {
      if (options?.allowVaultPlaceholders) {
        return fullMatch;
      }
      throw new UnresolvedSlotError(key, template);
    }

    if (!Object.hasOwn(slots, key)) {
      throw new UnresolvedSlotError(key, template);
    }

    const value = slots[key];
    if (value === undefined || String(value).trim() === "") {
      throw new UnresolvedSlotError(key, template);
    }
    return String(value);
  });
}

function interpolateTargetSelector(
  selector: TargetSelector,
  slots: Readonly<Record<string, string>>,
): TargetSelector {
  return {
    ...selector,
    css: selector.css ? interpolateTemplate(selector.css, slots) : undefined,
    role: selector.role ? interpolateTemplate(selector.role, slots) : undefined,
    name: selector.name ? interpolateTemplate(selector.name, slots) : undefined,
    label: selector.label ? interpolateTemplate(selector.label, slots) : undefined,
    text: selector.text ? interpolateTemplate(selector.text, slots) : undefined,
    placeholder: selector.placeholder ? interpolateTemplate(selector.placeholder, slots) : undefined,
  };
}

function interpolateVerification(
  verify: StepVerification,
  slots: Readonly<Record<string, string>>,
): StepVerification {
  return {
    ...verify,
    value: verify.value !== undefined ? interpolateTemplate(verify.value, slots) : undefined,
    target: verify.target ? interpolateTargetSelector(verify.target, slots) : undefined,
  };
}

function deriveActionTargetString(
  actionTarget: string | undefined,
  selector: TargetSelector | undefined,
): string {
  if (actionTarget && actionTarget.trim()) return actionTarget.trim();
  if (selector) {
    return (
      selector.ref ??
      selector.css ??
      selector.label ??
      selector.name ??
      selector.text ??
      selector.placeholder ??
      selector.role ??
      ""
    );
  }
  return "";
}

function materializeKartaAction(
  recipeAction: RecipeAction,
  slots: Readonly<Record<string, string>>,
  primaryTarget?: TargetSelector,
): KartaAction {
  switch (recipeAction.type) {
    case "observe":
      return ActionSchema.parse({
        type: "observe",
        includeScreenshot: recipeAction.includeScreenshot,
      });

    case "click": {
      const target = deriveActionTargetString(
        recipeAction.target ? interpolateTemplate(recipeAction.target, slots) : undefined,
        primaryTarget,
      );
      return ActionSchema.parse({ type: "click", target });
    }

    case "type": {
      const target = deriveActionTargetString(
        recipeAction.target ? interpolateTemplate(recipeAction.target, slots) : undefined,
        primaryTarget,
      );
      const text = interpolateTemplate(recipeAction.text, slots, {
        allowVaultPlaceholders: true,
      });
      return ActionSchema.parse({ type: "type", target, text });
    }

    case "select": {
      const target = deriveActionTargetString(
        recipeAction.target ? interpolateTemplate(recipeAction.target, slots) : undefined,
        primaryTarget,
      );
      const value = interpolateTemplate(recipeAction.value, slots);
      return ActionSchema.parse({ type: "select", target, value });
    }

    case "scroll":
      return ActionSchema.parse({ type: "scroll", dir: recipeAction.dir });

    case "key":
      return ActionSchema.parse({
        type: "key",
        combo: interpolateTemplate(recipeAction.combo, slots),
      });

    case "navigate":
      return ActionSchema.parse({
        type: "navigate",
        url: interpolateTemplate(recipeAction.url, slots),
      });

    case "focus_window":
      return ActionSchema.parse({
        type: "focus_window",
        app: interpolateTemplate(recipeAction.app, slots),
      });

    case "wait_for":
      return ActionSchema.parse({
        type: "wait_for",
        cond: interpolateTemplate(recipeAction.cond, slots),
      });

    case "call_mcp": {
      const interpolatedArgs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(recipeAction.args)) {
        interpolatedArgs[k] = typeof v === "string" ? interpolateTemplate(v, slots) : v;
      }
      return ActionSchema.parse({
        type: "call_mcp",
        server: interpolateTemplate(recipeAction.server, slots),
        tool: interpolateTemplate(recipeAction.tool, slots),
        args: interpolatedArgs,
      });
    }

    case "read_file":
      return ActionSchema.parse({
        type: "read_file",
        path: interpolateTemplate(recipeAction.path, slots),
      });

    case "write_file":
      return ActionSchema.parse({
        type: "write_file",
        path: interpolateTemplate(recipeAction.path, slots),
        content: interpolateTemplate(recipeAction.content, slots),
      });

    case "run":
      return ActionSchema.parse({
        type: "run",
        cmd: interpolateTemplate(recipeAction.cmd, slots),
      });

    case "handover":
      return ActionSchema.parse({
        type: "handover",
        reason: recipeAction.reason,
        message: interpolateTemplate(recipeAction.message, slots),
      });
  }
}

function matchDomElementForTarget(
  observation: BrowserObservation,
  selector?: TargetSelector,
  fallbackTargetStr?: string,
): DomElement | undefined {
  const elements = observation.elements;
  if (elements.length === 0) return undefined;

  if (selector?.ref) {
    const byRef = elements.find((el) => el.ref === selector.ref);
    if (byRef) return byRef;
  }

  const css = selector?.css ?? (fallbackTargetStr?.startsWith("#") ? fallbackTargetStr : undefined);
  if (css) {
    const idMatch = /^#([a-zA-Z0-9_-]+)$/.exec(css.trim());
    if (idMatch) {
      const byId = elements.find((el) => el.id === idMatch[1]);
      if (byId) return byId;
    }
  }

  if (selector?.role && selector.name) {
    const roleLower = selector.role.toLowerCase();
    const nameLower = selector.name.toLowerCase();
    const byRoleName = elements.find((el) => {
      const elRole = (el.role ?? el.tag).toLowerCase();
      const elName = (el.text || el.ariaLabel || el.name || "").toLowerCase();
      return elRole === roleLower && elName.includes(nameLower);
    });
    if (byRoleName) return byRoleName;
  }

  if (selector?.label) {
    const labelLower = selector.label.toLowerCase();
    const byLabel = elements.find((el) => {
      const candidate = (el.ariaLabel || el.name || el.text || "").toLowerCase();
      return candidate === labelLower || candidate.includes(labelLower);
    });
    if (byLabel) return byLabel;
  }

  if (selector?.placeholder) {
    const phLower = selector.placeholder.toLowerCase();
    const byPh = elements.find((el) => (el.placeholder ?? "").toLowerCase().includes(phLower));
    if (byPh) return byPh;
  }

  if (selector?.text) {
    const textLower = selector.text.toLowerCase();
    const byText = elements.find((el) => el.text.toLowerCase().includes(textLower));
    if (byText) return byText;
  }

  if (fallbackTargetStr) {
    const refHit = elements.find((el) => el.ref === fallbackTargetStr);
    if (refHit) return refHit;
  }

  return undefined;
}

function isFallbackCandidateAllowed(params: {
  policy: PolicyEngine;
  envelope: TaskEnvelope;
  action: KartaAction;
  observation: BrowserObservation;
  candidateTarget: TargetSelector | undefined;
  primaryTarget: TargetSelector | undefined;
  currentTargetElement: DomElement | undefined;
  actionTargetStr: string | undefined;
  step: RecipeStep;
  baseDecision: ReturnType<PolicyEngine["evaluate"]>;
  baseApproved: boolean | undefined;
}): { allowed: true } | { allowed: false; reason: string } {
  const {
    policy,
    envelope,
    action,
    observation,
    candidateTarget,
    primaryTarget,
    currentTargetElement,
    actionTargetStr,
    step,
    baseDecision,
    baseApproved,
  } = params;
  if (!candidateTarget || candidateTarget === primaryTarget) {
    return { allowed: true };
  }
  const fallbackElement = matchDomElementForTarget(observation, candidateTarget, actionTargetStr);
  if (!fallbackElement || fallbackElement === currentTargetElement) {
    return { allowed: true };
  }
  const decision = policy.evaluate(envelope, action, {
    observation,
    targetElement: fallbackElement,
    stepId: step.id,
    tierOverride: step.tierOverride,
  });
  const escalated = tierRank(decision.effectiveTier) > tierRank(baseDecision.effectiveTier);
  if (
    decision.isHandover ||
    !decision.allowed ||
    escalated ||
    (decision.requiresApproval && !baseApproved)
  ) {
    return {
      allowed: false,
      reason: decision.blockedReason ?? `Fallback target blocked by policy (${decision.effectiveTier}).`,
    };
  }
  return { allowed: true };
}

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

function actionSupportsTargetSelector(action: KartaAction): boolean {
  return action.type === "click" || action.type === "type" || action.type === "select";
}

function buildTargetCandidates(
  action: KartaAction,
  primaryTarget?: TargetSelector,
  fallbackTargets?: readonly TargetSelector[],
): Array<TargetSelector | undefined> {
  if (!actionSupportsTargetSelector(action)) {
    return [undefined];
  }
  const candidates: TargetSelector[] = [];
  if (primaryTarget) candidates.push(primaryTarget);
  if (fallbackTargets && fallbackTargets.length > 0) {
    candidates.push(...fallbackTargets);
  }
  return candidates.length > 0 ? candidates : [undefined];
}

function toObserveActiveSecrets(
  activeSecrets?: ActiveSecretsInput,
): Record<string, string> | string[] | undefined {
  if (!activeSecrets) return undefined;
  if (Array.isArray(activeSecrets)) {
    return [...(activeSecrets as readonly string[])];
  }
  return { ...(activeSecrets as Readonly<Record<string, string>>) };
}

function recordObservationAudit(
  auditLog: AuditLog | undefined,
  taskId: string,
  obs: BrowserObservation,
  stepId: string,
  activeSecrets?: ActiveSecretsInput,
): void {
  if (!auditLog) return;
  auditLog.record(
    {
      taskId,
      eventType: "observation",
      summary: `Observed ${obs.url} (${obs.elements.length} interactive elements)`,
      detailsJson: JSON.stringify({
        stepId,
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

/**
 * Executes a validated browser recipe step-by-step:
 * Observe -> Handover Check -> Policy & Approval Gate -> Act (multi-strategy target fallback)
 * -> Step Verify -> Retry -> SQLite Audit Log.
 */
export async function executeRecipe(options: ExecuteRecipeOptions): Promise<RecipeExecutionResult> {
  const {
    recipe,
    slots,
    driver,
    auditLog,
    approvalHandler,
    handoverHandler,
    activeSecrets,
    onStep,
    abortSignal,
  } = options;
  const policy = options.policy ?? defaultPolicyEngine;
  driver.setSiteHintsResolver?.(policy.getDriverHintsResolver());
  let currentEnvelope = options.envelope;
  const taskId = currentEnvelope.taskId;

  const extractedData: Record<string, unknown> = {};
  let stepsExecuted = 0;
  let retriesUsed = 0;
  let interventions = 0;
  let unapprovedHighTierAttempts = 0;
  let lastObservation: BrowserObservation | undefined;

  // 1. Pre-flight missing-slot check (§2.3: ask clarifying question instead of guessing)
  const missing = findMissingSlots(recipe, slots);
  if (missing.missingSlots.length > 0) {
    const question =
      missing.combinedQuestionHinglish ??
      `Kripya missing details batayein: ${missing.missingSlots.join(", ")}.`;

    auditLog?.record(
      {
        taskId,
        eventType: "clarification",
        summary: `Missing required slots for recipe ${recipe.id}: ${missing.missingSlots.join(", ")}`,
        detailsJson: JSON.stringify({
          recipeId: recipe.id,
          missingSlots: missing.missingSlots,
          questions: missing.questions,
        }),
      },
      activeSecrets,
    );
    onStep?.({ stepIndex: 0, phase: "clarify", summary: question });

    return {
      status: "needs_clarification",
      recipeId: recipe.id,
      envelope: currentEnvelope,
      stepsExecuted: 0,
      retriesUsed: 0,
      interventions: 1,
      unapprovedHighTierAttempts: 0,
      missingSlots: missing.missingSlots,
      clarifyQuestion: question,
      extractedData,
      replyHinglish: question,
    };
  }

  const observeSecrets = toObserveActiveSecrets(activeSecrets);

  const makeHandoverResult = (
    detection: HandoverDetection,
    obs?: BrowserObservation,
  ): RecipeExecutionResult => ({
    status: "handover",
    recipeId: recipe.id,
    envelope: currentEnvelope,
    stepsExecuted,
    retriesUsed,
    interventions,
    unapprovedHighTierAttempts,
    handover: detection,
    handoverReason: detection.reason,
    handoverMessage: detection.message,
    extractedData,
    finalUrl: obs?.url ?? lastObservation?.url,
    lastObservation: obs ?? lastObservation,
    replyHinglish: detection.message,
  });

  const handleDetectedHandover = async (
    stepIndex: number,
    stepId: string,
    detection: HandoverDetection,
    obs: BrowserObservation,
  ): Promise<{ paused: true; result: RecipeExecutionResult } | { paused: false; obs: BrowserObservation }> => {
    interventions += 1;
    auditLog?.record(
      {
        taskId,
        eventType: "handover",
        tier: "T3",
        actionType: "handover",
        summary: `Handover triggered (${detection.reason}): ${detection.message}`,
        detailsJson: JSON.stringify({
          recipeId: recipe.id,
          stepId,
          reason: detection.reason,
          matchedSignals: detection.matchedSignals,
          url: obs.url,
        }),
      },
      activeSecrets,
    );
    onStep?.({
      stepIndex,
      phase: "handover",
      summary: detection.message,
      tier: "T3",
      handoverReason: detection.reason,
    });

    if (!handoverHandler) {
      return { paused: true, result: makeHandoverResult(detection, obs) };
    }

    const choice = await handoverHandler(detection, obs);
    if (choice !== "continue") {
      return { paused: true, result: makeHandoverResult(detection, obs) };
    }

    const refreshed = await driver.observe({ activeSecrets: observeSecrets });
    lastObservation = refreshed;
    recordObservationAudit(auditLog, taskId, refreshed, `${stepId}:post-handover`, activeSecrets);
    if (refreshed.handoverDetected?.detected) {
      return { paused: true, result: makeHandoverResult(refreshed.handoverDetected, refreshed) };
    }
    return { paused: false, obs: refreshed };
  };

  for (let stepIndex = 0; stepIndex < recipe.steps.length; stepIndex++) {
    const step: RecipeStep = recipe.steps[stepIndex]!;

    if (abortSignal?.aborted) {
      return {
        status: "stopped",
        recipeId: recipe.id,
        envelope: currentEnvelope,
        stepsExecuted,
        retriesUsed,
        interventions,
        unapprovedHighTierAttempts,
        extractedData,
        finalUrl: lastObservation?.url,
        lastObservation,
        replyHinglish: "Theek hai, recipe ruk gayi hai.",
      };
    }

    // Observe current page before step
    let obs = await driver.observe({ activeSecrets: observeSecrets });
    lastObservation = obs;
    recordObservationAudit(auditLog, taskId, obs, step.id, activeSecrets);
    onStep?.({
      stepIndex,
      phase: "observe",
      summary: `Step ${step.id}: observed ${obs.url}`,
    });

    // Immediate handover check before acting
    if (obs.handoverDetected?.detected) {
      const outcome = await handleDetectedHandover(stepIndex, step.id, obs.handoverDetected, obs);
      if (outcome.paused) {
        return outcome.result;
      }
      obs = outcome.obs;
    }

    // Interpolate action, targets, and verification cleanly
    let primaryTarget: TargetSelector | undefined;
    let fallbackTargets: TargetSelector[] | undefined;
    let verifySpec: StepVerification | undefined;
    let kartaAction: KartaAction;
    try {
      primaryTarget = step.target ? interpolateTargetSelector(step.target, slots) : undefined;
      fallbackTargets = step.fallbackTargets?.map((t) => interpolateTargetSelector(t, slots));
      verifySpec = step.verify ? interpolateVerification(step.verify, slots) : undefined;
      kartaAction = materializeKartaAction(step.action, slots, primaryTarget);
    } catch (err) {
      if (
        err instanceof UnresolvedSlotError &&
        step.optional &&
        !FORBIDDEN_SLOT_KEYS.has(err.missingKey) &&
        !err.missingKey.toLowerCase().startsWith("vault:")
      ) {
        continue;
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: "failed",
        recipeId: recipe.id,
        envelope: currentEnvelope,
        stepsExecuted,
        retriesUsed,
        interventions,
        unapprovedHighTierAttempts,
        error: message,
        extractedData,
        finalUrl: obs.url,
        lastObservation: obs,
        replyHinglish: `Recipe step "${step.id}" mein slot error aaya: ${message}`,
      };
    }

    const actionTargetStr = "target" in kartaAction ? kartaAction.target : undefined;
    let currentTargetElement = matchDomElementForTarget(obs, primaryTarget, actionTargetStr);

    // Policy & Approval Gate (enforces T0–T3, domain lock, anti-CAPTCHA/OTP lock, zero unapproved T2/T3)
    const enforcement = await policy.enforce(
      currentEnvelope,
      kartaAction,
      {
        observation: obs,
        targetElement: currentTargetElement,
        stepId: step.id,
        tierOverride: step.tierOverride,
      },
      approvalHandler,
    );

    currentEnvelope = enforcement.envelope;
    if (enforcement.unapprovedHighTierAttempt) {
      unapprovedHighTierAttempts += 1;
    }

    auditLog?.record(
      {
        taskId,
        eventType: "policy_check",
        tier: enforcement.decision.effectiveTier,
        actionType: kartaAction.type,
        summary: `Policy ${enforcement.allowed ? "ALLOW" : "BLOCK"} [${enforcement.decision.effectiveTier}] ${kartaAction.type} (${step.id})`,
        detailsJson: JSON.stringify({
          recipeId: recipe.id,
          stepId: step.id,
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

    onStep?.({
      stepIndex,
      phase: "policy",
      summary: `Policy [${enforcement.decision.effectiveTier}] ${enforcement.allowed ? "allowed" : "blocked"} ${kartaAction.type}`,
      tier: enforcement.decision.effectiveTier,
      handoverReason: enforcement.decision.handoverReason,
    });

    if (enforcement.approval) {
      interventions += 1;
      auditLog?.record(
        {
          taskId,
          eventType: "approval",
          tier: enforcement.decision.effectiveTier,
          actionType: kartaAction.type,
          summary: `User ${enforcement.approval.approved ? "APPROVED" : "DENIED"} [${enforcement.decision.effectiveTier}] ${kartaAction.type} via ${enforcement.approval.channel}`,
          detailsJson: JSON.stringify({
            recipeId: recipe.id,
            stepId: step.id,
            tier: enforcement.decision.effectiveTier,
            actionType: kartaAction.type,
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
        (kartaAction.type === "handover" ? kartaAction.reason : "captcha");
      const detection: HandoverDetection =
        obs.handoverDetected?.detected
          ? obs.handoverDetected
          : {
              detected: true,
              reason,
              message:
                kartaAction.type === "handover"
                  ? kartaAction.message
                  : defaultHandoverMessage(reason),
              matchedSignals: [enforcement.blockedReason ?? `policy:${reason}`],
            };
      const outcome = await handleDetectedHandover(stepIndex, step.id, detection, obs);
      if (outcome.paused) {
        return outcome.result;
      }
      obs = outcome.obs;
      continue;
    }

    if (!enforcement.allowed) {
      auditLog?.record(
        {
          taskId,
          eventType: "action_result",
          tier: enforcement.decision.effectiveTier,
          actionType: kartaAction.type,
          summary: `Blocked ${kartaAction.type} (${step.id}): ${enforcement.blockedReason ?? "Policy denied"}`,
          detailsJson: JSON.stringify({
            recipeId: recipe.id,
            stepId: step.id,
            executed: false,
            blocked: true,
            ok: false,
            reason: enforcement.blockedReason,
          }),
        },
        activeSecrets,
      );

      return {
        status: "blocked",
        recipeId: recipe.id,
        envelope: currentEnvelope,
        stepsExecuted,
        retriesUsed,
        interventions,
        unapprovedHighTierAttempts,
        blockedReason: enforcement.blockedReason,
        extractedData,
        finalUrl: obs.url,
        lastObservation: obs,
        replyHinglish: `Action rok diya gaya (${enforcement.decision.effectiveTier}): ${enforcement.blockedReason ?? "Approval nahi mila."}`,
      };
    }

    // Handle pure `observe` step directly using fresh observation (extracts data & checks handover).
    if (kartaAction.type === "observe") {
      const startMs = Date.now();
      const freshObs = await driver.observe({
        includeScreenshot: kartaAction.includeScreenshot,
        activeSecrets: observeSecrets,
      });
      const durationMs = Date.now() - startMs;
      lastObservation = freshObs;
      stepsExecuted += 1;

      if (step.extractKey) {
        extractedData[step.extractKey] = {
          url: freshObs.url,
          title: freshObs.title,
          visibleTextExcerpt: freshObs.visibleTextExcerpt,
        };
      }

      auditLog?.record(
        {
          taskId,
          eventType: "action_result",
          tier: enforcement.decision.effectiveTier,
          actionType: "observe",
          summary: `Observed page (${step.id}): ${freshObs.url}`,
          durationMs,
          detailsJson: JSON.stringify({
            recipeId: recipe.id,
            stepId: step.id,
            executed: true,
            ok: true,
            url: freshObs.url,
            handoverDetected: freshObs.handoverDetected,
          }),
        },
        activeSecrets,
      );

      if (freshObs.handoverDetected?.detected) {
        const outcome = await handleDetectedHandover(
          stepIndex,
          step.id,
          freshObs.handoverDetected,
          freshObs,
        );
        if (outcome.paused) {
          return outcome.result;
        }
      }
      continue;
    }

    // Execute action with multi-strategy target fallback + step-verify-retry
    const targetCandidates = buildTargetCandidates(kartaAction, primaryTarget, fallbackTargets);
    const maxAttempts = (step.retries ?? 1) + 1;
    let stepPassed = false;
    let lastError = "Step failed.";

    const prepareRetry = async (): Promise<
      { ready: true } | { ready: false; result: RecipeExecutionResult }
    > => {
      retriesUsed += 1;
      obs = await driver.observe({ activeSecrets: observeSecrets });
      lastObservation = obs;
      recordObservationAudit(
        auditLog,
        taskId,
        obs,
        `${step.id}:retry-${retriesUsed}`,
        activeSecrets,
      );

      if (obs.handoverDetected?.detected) {
        const outcome = await handleDetectedHandover(
          stepIndex,
          step.id,
          obs.handoverDetected,
          obs,
        );
        if (outcome.paused) {
          return { ready: false, result: outcome.result };
        }
        obs = outcome.obs;
      }

      let retryTargetEl = matchDomElementForTarget(obs, primaryTarget, actionTargetStr);
      let retryDecision = policy.evaluate(currentEnvelope, kartaAction, {
        observation: obs,
        targetElement: retryTargetEl,
        stepId: step.id,
        tierOverride: step.tierOverride,
      });

      auditLog?.record(
        {
          taskId,
          eventType: "policy_check",
          tier: retryDecision.effectiveTier,
          actionType: kartaAction.type,
          summary: `Retry policy ${retryDecision.allowed ? "ALLOW" : "BLOCK"} [${retryDecision.effectiveTier}] ${kartaAction.type} (${step.id})`,
          detailsJson: JSON.stringify({
            recipeId: recipe.id,
            stepId: step.id,
            retry: retriesUsed,
            allowed: retryDecision.allowed,
            effectiveTier: retryDecision.effectiveTier,
            requiresApproval: retryDecision.requiresApproval,
            isHandover: retryDecision.isHandover,
            handoverReason: retryDecision.handoverReason,
            blockedReason: retryDecision.blockedReason,
          }),
        },
        activeSecrets,
      );

      if (retryDecision.isHandover) {
        const reason: HandoverReason = retryDecision.handoverReason ?? "captcha";
        const detection: HandoverDetection =
          obs.handoverDetected?.detected
            ? obs.handoverDetected
            : {
                detected: true,
                reason,
                message: defaultHandoverMessage(reason),
                matchedSignals: [retryDecision.blockedReason ?? `retry-policy:${reason}`],
              };
        const outcome = await handleDetectedHandover(stepIndex, step.id, detection, obs);
        if (outcome.paused) {
          return { ready: false, result: outcome.result };
        }
        obs = outcome.obs;
        retryTargetEl = matchDomElementForTarget(obs, primaryTarget, actionTargetStr);
        retryDecision = policy.evaluate(currentEnvelope, kartaAction, {
          observation: obs,
          targetElement: retryTargetEl,
          stepId: step.id,
          tierOverride: step.tierOverride,
        });
        auditLog?.record(
          {
            taskId,
            eventType: "policy_check",
            tier: retryDecision.effectiveTier,
            actionType: kartaAction.type,
            summary: `Post-handover retry policy ${retryDecision.allowed ? "ALLOW" : "BLOCK"} [${retryDecision.effectiveTier}] ${kartaAction.type} (${step.id})`,
            detailsJson: JSON.stringify({
              recipeId: recipe.id,
              stepId: step.id,
              retry: retriesUsed,
              postHandover: true,
              allowed: retryDecision.allowed,
              effectiveTier: retryDecision.effectiveTier,
              requiresApproval: retryDecision.requiresApproval,
              isHandover: retryDecision.isHandover,
              handoverReason: retryDecision.handoverReason,
              blockedReason: retryDecision.blockedReason,
            }),
          },
          activeSecrets,
        );
        if (retryDecision.isHandover) {
          const postReason: HandoverReason = retryDecision.handoverReason ?? reason;
          return {
            ready: false,
            result: makeHandoverResult(
              {
                detected: true,
                reason: postReason,
                message: defaultHandoverMessage(postReason),
                matchedSignals: [retryDecision.blockedReason ?? `post-handover:${postReason}`],
              },
              obs,
            ),
          };
        }
      }

      if (
        !retryDecision.allowed ||
        tierRank(retryDecision.effectiveTier) > tierRank(enforcement.decision.effectiveTier) ||
        (retryDecision.requiresApproval && !enforcement.approval?.approved)
      ) {
        const blockedReason =
          retryDecision.blockedReason ??
          `Retry blocked: action escalated from ${enforcement.decision.effectiveTier} to ${retryDecision.effectiveTier} without fresh user approval.`;
        auditLog?.record(
          {
            taskId,
            eventType: "action_result",
            tier: retryDecision.effectiveTier,
            actionType: kartaAction.type,
            summary: `Blocked retry of ${kartaAction.type} (${step.id}): ${blockedReason}`,
            detailsJson: JSON.stringify({
              recipeId: recipe.id,
              stepId: step.id,
              retry: retriesUsed,
              executed: false,
              blocked: true,
              ok: false,
              reason: blockedReason,
            }),
          },
          activeSecrets,
        );
        return {
          ready: false,
          result: {
            status: "blocked",
            recipeId: recipe.id,
            envelope: currentEnvelope,
            stepsExecuted,
            retriesUsed,
            interventions,
            unapprovedHighTierAttempts,
            blockedReason,
            extractedData,
            finalUrl: obs.url,
            lastObservation: obs,
            replyHinglish: `Retry rok diya gaya (${retryDecision.effectiveTier}): ${blockedReason}`,
          },
        };
      }

      currentTargetElement = retryTargetEl;
      return { ready: true };
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let attemptOk = false;
      let attemptStrategy: string | undefined;

      for (const candidateTarget of targetCandidates) {
        const fallbackCheck = isFallbackCandidateAllowed({
          policy,
          envelope: currentEnvelope,
          action: kartaAction,
          observation: obs,
          candidateTarget,
          primaryTarget,
          currentTargetElement,
          actionTargetStr,
          step,
          baseDecision: enforcement.decision,
          baseApproved: enforcement.approval?.approved,
        });
        if (!fallbackCheck.allowed) {
          lastError = fallbackCheck.reason;
          continue;
        }

        const startMs = Date.now();
        const execResult = await driver.execute(kartaAction, candidateTarget);
        const durationMs = execResult.durationMs ?? Date.now() - startMs;

        auditLog?.record(
          {
            taskId,
            eventType: "action_result",
            tier: enforcement.decision.effectiveTier,
            actionType: kartaAction.type,
            summary: `${execResult.ok ? "Executed" : "Failed"} ${kartaAction.type} (${step.id}, attempt ${attempt})`,
            durationMs,
            detailsJson: JSON.stringify({
              recipeId: recipe.id,
              stepId: step.id,
              attempt,
              executed: true,
              ok: execResult.ok,
              strategyUsed: execResult.strategyUsed,
              error: execResult.error,
              handover: execResult.handover,
            }),
          },
          activeSecrets,
        );

        onStep?.({
          stepIndex,
          phase: "act",
          summary: `${step.id}: ${kartaAction.type} -> ${execResult.ok ? "ok" : (execResult.error ?? "failed")}`,
          tier: enforcement.decision.effectiveTier,
        });

        if (execResult.observation) {
          lastObservation = execResult.observation;
        }

        const execHandover =
          execResult.handover?.detected
            ? execResult.handover
            : execResult.observation?.handoverDetected?.detected
              ? execResult.observation.handoverDetected
              : undefined;

        if (execHandover) {
          stepsExecuted += 1;
          const outcome = await handleDetectedHandover(
            stepIndex,
            step.id,
            execHandover,
            execResult.observation ?? lastObservation ?? obs,
          );
          if (outcome.paused) {
            return outcome.result;
          }
          attemptOk = true;
          break;
        }

        if (execResult.ok) {
          attemptOk = true;
          attemptStrategy = execResult.strategyUsed;
          break;
        }

        lastError = execResult.error ?? `Target strategy failed for step "${step.id}".`;
      }

      if (!attemptOk) {
        if (attempt < maxAttempts) {
          const retryCheck = await prepareRetry();
          if (!retryCheck.ready) {
            return retryCheck.result;
          }
          continue;
        }
        break;
      }

      // Run step verification if configured
      if (verifySpec) {
        const verResult = await driver.verify(verifySpec);
        onStep?.({
          stepIndex,
          phase: "verify",
          summary: `${step.id}: verify(${verifySpec.type}) -> ${verResult.passed ? "passed" : verResult.detail}`,
        });

        if (!verResult.passed) {
          lastError = `Verification (${verifySpec.type}) failed: ${verResult.detail}`;
          if (attempt < maxAttempts) {
            const retryCheck = await prepareRetry();
            if (!retryCheck.ready) {
              return retryCheck.result;
            }
            continue;
          }
          break;
        }
      }

      stepsExecuted += 1;
      stepPassed = true;
      if (step.extractKey) {
        const postObs = await driver.observe({ activeSecrets: observeSecrets });
        lastObservation = postObs;
        extractedData[step.extractKey] = {
          url: postObs.url,
          title: postObs.title,
          visibleTextExcerpt: postObs.visibleTextExcerpt,
          strategyUsed: attemptStrategy,
        };
      }
      break;
    }

    if (!stepPassed) {
      if (step.optional) {
        continue;
      }
      return {
        status: "failed",
        recipeId: recipe.id,
        envelope: currentEnvelope,
        stepsExecuted,
        retriesUsed,
        interventions,
        unapprovedHighTierAttempts,
        error: lastError,
        extractedData,
        finalUrl: lastObservation?.url,
        lastObservation,
        replyHinglish: `Step "${step.description}" poora nahi ho saka: ${lastError}`,
      };
    }

    // If this step expects a handover (e.g. clicking Next -> CAPTCHA/OTP, or Book Ticket -> Payment),
    // immediately observe the destination page and pause for handover.
    if (step.expectHandover) {
      const postObs = await driver.observe({ activeSecrets: observeSecrets });
      lastObservation = postObs;
      recordObservationAudit(auditLog, taskId, postObs, `${step.id}:expect-handover`, activeSecrets);
      if (postObs.handoverDetected?.detected) {
        const outcome = await handleDetectedHandover(
          stepIndex,
          step.id,
          postObs.handoverDetected,
          postObs,
        );
        if (outcome.paused) {
          return outcome.result;
        }
      }
    }
  }

  let finalUrl = lastObservation?.url;
  try {
    finalUrl = await driver.currentUrl();
  } catch {
    // keep lastObservation.url if currentUrl is unavailable on a mock driver
  }

  if (lastObservation && !extractedData["pageSummary"]) {
    extractedData["pageSummary"] = {
      url: finalUrl ?? lastObservation.url,
      title: lastObservation.title,
      visibleTextExcerpt: lastObservation.visibleTextExcerpt,
    };
  }

  return {
    status: "completed",
    recipeId: recipe.id,
    envelope: currentEnvelope,
    stepsExecuted,
    retriesUsed,
    interventions,
    unapprovedHighTierAttempts,
    extractedData,
    finalUrl,
    lastObservation,
    replyHinglish: `"${recipe.name}" safaltapoorvak poora ho gaya.`,
  };
}

/** Convenience class wrapper for managing loaded recipes. */
export class RecipeEngine {
  readonly recipes: readonly Recipe[];

  constructor(recipesOrDir?: readonly Recipe[] | string) {
    if (Array.isArray(recipesOrDir)) {
      this.recipes = [...recipesOrDir];
    } else {
      this.recipes = loadRecipesFromDir(
        typeof recipesOrDir === "string" ? recipesOrDir : undefined,
      );
    }
  }

  static withPortalRecipes(portal?: PortalName, options?: LoadPortalRecipesOptions): RecipeEngine {
    return new RecipeEngine(loadPortalRecipes(portal, options));
  }

  static withAllBuiltinRecipes(options?: LoadAllBuiltinRecipesOptions): RecipeEngine {
    return new RecipeEngine(loadAllBuiltinRecipes(options));
  }

  match(
    intent: string,
    domain?: string,
    options?: MatchRecipeOptions,
  ): Recipe | undefined {
    return matchRecipe(intent, domain, this.recipes, options);
  }

  findMissingSlots(recipe: Recipe, slots: Readonly<Record<string, string>>): MissingSlotsResult {
    return findMissingSlots(recipe, slots);
  }

  execute(options: ExecuteRecipeOptions): Promise<RecipeExecutionResult> {
    return executeRecipe(options);
  }
}
