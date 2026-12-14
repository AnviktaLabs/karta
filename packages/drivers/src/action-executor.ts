import type { Locator, Page } from "playwright-core";
import {
  ActionExecutionResultSchema,
  StepVerificationResultSchema,
  VAULT_TOKEN_PATTERN,
  extractVaultTokenKeys,
  type ActionExecutionResult,
  type KartaAction,
  type RedactionBox,
  type SiteActionHints,
  type SiteDriverHints,
  type SiteDriverHintsResolver,
  type StepVerification,
  type StepVerificationResult,
  type TargetSelector,
  type TargetStrategy,
  type VaultResolver,
} from "@anvikta-labs/karta-shared";
import type { DomEvalElement, DomEvalGlobal } from "./dom-eval-types.js";
import {
  observePage,
  redactTextWithSecrets,
  type ActiveDomSecrets,
  type ObservePageOptions,
} from "./dom-observer.js";
import {
  HANDOVER_MESSAGES,
  detectHandover,
  isCaptchaOrOtpElementMeta,
  type CaptchaOrOtpCheckResult,
  type CaptchaOrOtpTargetMeta,
} from "./handover-detector.js";

export const ALLOWED_NAVIGATION_PROTOCOLS = new Set(["http:", "https:"]);
export const DEFAULT_ACTION_TIMEOUT_MS = 10_000;
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 20_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 4_000;

const DOM_REF_RE = /^@e[1-9]\d*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ANY_VAULT_TEMPLATE_PREFIX_RE = /\{\{\s*vault:/i;

export interface VaultSecretTypedEvent {
  key: string;
  value: string;
  origin: string;
  bbox?: RedactionBox;
}

export interface ExecuteActionOptions {
  resolvedTarget?: TargetSelector;
  timeoutMs?: number;
  navigationTimeoutMs?: number;
  activeSecrets?: ActiveDomSecrets;
  activeVaultSecrets?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  observeDefaults?: ObservePageOptions;
  ignoreLoginWall?: boolean;
  /** Domain-bound vault resolver (backed by Rust NativeVault) for `{{vault:<key>}}` tokens. */
  vaultResolver?: VaultResolver;
  /** Explicit T2-approved opt-in allowing vault typing into visible non-password fields (§5.2). */
  allowVisibleVaultField?: boolean;
  /** Callback invoked after vault typing succeeds so the driver tracks active secrets and bboxes. */
  onVaultSecretTyped?: (event: VaultSecretTypedEvent) => void;
  /** Explicit site-specific driver hints for the current page. */
  siteHints?: SiteDriverHints;
  /** Optional dynamic URL -> SiteDriverHints resolver (handles redirects & post-navigation pages). */
  siteHintsResolver?: SiteDriverHintsResolver;
}

export interface VerifyStepOptions {
  timeoutMs?: number;
  previousDomHash?: string;
  previousUrl?: string;
}

export interface ResolvedLocatorResult {
  locator: Locator;
  strategyUsed: TargetStrategy;
}

/**
 * Validates that a navigation URL uses only `http:` or `https:`.
 * Explicitly blocks `javascript:`, `file:`, `chrome:`, `edge:`, `data:`, `blob:`, `about:`, etc.
 */
export function validateNavigationUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error("Blocked invalid navigation URL (empty or contains control characters).");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Blocked malformed navigation URL: "${trimmed}"`);
  }

  const protocol = parsed.protocol.toLowerCase();
  if (!ALLOWED_NAVIGATION_PROTOCOLS.has(protocol)) {
    throw new Error(
      `Blocked unsafe URL protocol "${protocol}". Only http: and https: URLs are allowed.`,
    );
  }

  return parsed;
}

function looksLikeCssSelector(value: string): boolean {
  const s = value.trim();
  if (!s) return false;
  if (s.startsWith("#") || s.startsWith(".") || s.startsWith("[")) return true;
  if (/^[a-z][a-z0-9-]*(\[|\.|#|:[a-z])/i.test(s)) return true;
  if (s.includes(" > ") || s.includes("[data-") || s.includes("[name=") || s.includes("[id=")) {
    return true;
  }
  return false;
}

type PlaywrightAriaRole = Parameters<Page["getByRole"]>[0];

const COMMON_INTERACTIVE_ROLES: readonly PlaywrightAriaRole[] = [
  "button",
  "link",
  "textbox",
  "combobox",
  "checkbox",
  "radio",
  "searchbox",
  "spinbutton",
  "tab",
  "menuitem",
  "switch",
];

async function findVisibleOrFirstMatch(locator: Locator): Promise<Locator | undefined> {
  try {
    const count = await locator.count();
    if (count === 0) return undefined;
    const limit = Math.min(count, 8);
    for (let i = 0; i < limit; i += 1) {
      const candidate = locator.nth(i);
      if (await candidate.isVisible().catch(() => false)) {
        return candidate;
      }
    }
    return locator.first();
  } catch {
    return undefined;
  }
}

interface CandidateLocator {
  strategy: TargetStrategy;
  locator: Locator;
}

function buildTargetCandidates(
  page: Page,
  rawTarget?: string,
  selector?: TargetSelector,
): CandidateLocator[] {
  const candidates: CandidateLocator[] = [];
  const exact = selector?.exact ?? false;
  const trimmedRaw = rawTarget?.trim();

  // @eN ref strategy (highest priority; strictly validate DOM_REF_RE before selector interpolation).
  // When an explicit selector object is provided without `ref` (e.g. an alternate CSS/role fallback
  // after a stale `@eN`), do not re-inject `rawTarget`'s stale ref ahead of the explicit selector.
  const rawRef = selector
    ? selector.ref
    : trimmedRaw && DOM_REF_RE.test(trimmedRaw)
      ? trimmedRaw
      : undefined;
  const ref = rawRef && DOM_REF_RE.test(rawRef) ? rawRef : undefined;
  if (ref) {
    candidates.push({
      strategy: "ref",
      locator: page.locator(`[data-karta-ref="${ref}"]`),
    });
  }

  const css =
    selector?.css ??
    (!selector && trimmedRaw && !DOM_REF_RE.test(trimmedRaw) && looksLikeCssSelector(trimmedRaw)
      ? trimmedRaw
      : undefined);
  if (css) {
    candidates.push({
      strategy: "css",
      locator: page.locator(css),
    });
  }

  if (selector?.role) {
    candidates.push({
      strategy: "role",
      locator: page.getByRole(
        selector.role as PlaywrightAriaRole,
        selector.name ? { name: selector.name, exact } : undefined,
      ),
    });
  } else if (selector?.name) {
    for (const role of COMMON_INTERACTIVE_ROLES) {
      candidates.push({
        strategy: "role",
        locator: page.getByRole(role, { name: selector.name, exact }),
      });
    }
  }

  if (selector?.label) {
    candidates.push({
      strategy: "label",
      locator: page.getByLabel(selector.label, { exact }),
    });
  }

  if (selector?.placeholder) {
    candidates.push({
      strategy: "placeholder",
      locator: page.getByPlaceholder(selector.placeholder, { exact }),
    });
  }

  if (selector?.text) {
    candidates.push({
      strategy: "text",
      locator: page.getByText(selector.text, { exact }),
    });
  }

  // Plain string fallback when rawTarget is not @eN and not already covered
  if (trimmedRaw && !DOM_REF_RE.test(trimmedRaw)) {
    if (!selector?.label) {
      candidates.push({
        strategy: "label",
        locator: page.getByLabel(trimmedRaw, { exact: false }),
      });
    }
    if (!selector?.placeholder) {
      candidates.push({
        strategy: "placeholder",
        locator: page.getByPlaceholder(trimmedRaw, { exact: false }),
      });
    }
    if (!selector?.role && !selector?.name) {
      for (const role of ["button", "link", "textbox", "combobox", "checkbox"] as const) {
        candidates.push({
          strategy: "role",
          locator: page.getByRole(role, { name: trimmedRaw, exact: false }),
        });
      }
    }
    if (!selector?.text) {
      candidates.push({
        strategy: "text",
        locator: page.getByText(trimmedRaw, { exact: false }),
      });
    }
  }

  return candidates;
}

/**
 * Multi-strategy target resolver:
 * 1. `@eN` ref (`[data-karta-ref="@eN"]`)
 * 2. explicit `css` selector
 * 3. ARIA `role` + `name`
 * 4. `label`
 * 5. `placeholder`
 * 6. visible `text`
 */
export async function resolveTargetLocator(
  page: Page,
  rawTarget?: string,
  selector?: TargetSelector,
  timeoutMs = 2_500,
): Promise<ResolvedLocatorResult> {
  const candidates = buildTargetCandidates(page, rawTarget, selector);
  if (candidates.length === 0) {
    throw new Error("Target resolution failed: no target string or selector was provided.");
  }

  // Fast pass: check all strategies in priority order immediately.
  for (const candidate of candidates) {
    const matched = await findVisibleOrFirstMatch(candidate.locator);
    if (matched) {
      return { locator: matched, strategyUsed: candidate.strategy };
    }
  }

  // Retry pass up to timeoutMs (handles async DOM updates after recent actions).
  const deadline = Date.now() + Math.min(timeoutMs, 3_000);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const candidate of candidates) {
      const matched = await findVisibleOrFirstMatch(candidate.locator);
      if (matched) {
        return { locator: matched, strategyUsed: candidate.strategy };
      }
    }
  }

  const desc = selector ? JSON.stringify(selector) : rawTarget ?? "(empty)";
  throw new Error(`Could not resolve target element: ${desc}`);
}

/**
 * Inspects a live DOM element before clicking/typing to enforce §5.1 defense-in-depth:
 * Karta NEVER clicks, types into, or submits CAPTCHA or OTP controls.
 */
async function checkLocatorForCaptchaOrOtp(locator: Locator): Promise<CaptchaOrOtpCheckResult> {
  try {
    const meta: CaptchaOrOtpTargetMeta = await locator.evaluate((node) => {
      const g = globalThis as unknown as Partial<DomEvalGlobal>;
      const doc = g.document;
      const win = g.window;
      const el = node as unknown as DomEvalElement;

      const getCls = (item: DomEvalElement): string => {
        if (typeof item.className === "string") return item.className;
        return item.className?.baseVal ?? "";
      };

      let labelText = "";
      if (el.id && doc) {
        const esc = el.id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        try {
          const lbl = doc.querySelector(`label[for="${esc}"]`);
          if (lbl?.textContent) labelText = lbl.textContent.trim();
        } catch {
          // Ignore unusual IDs.
        }
      }
      if (!labelText && el.closest) {
        const wrap = el.closest("label");
        if (wrap?.textContent) labelText = wrap.textContent.trim();
      }

      const ancestorSignals: string[] = [];
      let parent = el.parentElement ?? null;
      let depth = 0;
      while (parent && depth < 4) {
        const parts = [
          parent.id ?? "",
          getCls(parent),
          parent.getAttribute?.("aria-label") ?? "",
          parent.getAttribute?.("data-captcha") ? "data-captcha" : "",
          parent.getAttribute?.("data-sitekey") ? "g-recaptcha" : "",
        ].filter(Boolean);
        if (parts.length > 0) ancestorSignals.push(parts.join(" "));
        parent = parent.parentElement ?? null;
        depth += 1;
      }

      const tag = el.tagName?.toLowerCase();
      const rawSrc =
        tag === "iframe" || tag === "img" ? el.getAttribute?.("src") ?? undefined : undefined;
      const insideSubframe = Boolean(win && win.top && win !== win.top);
      const iframeSrc = rawSrc ?? (insideSubframe ? win?.location?.href : undefined);
      const ariaOrAlt =
        el.getAttribute?.("aria-label") ??
        (tag === "img" ? el.getAttribute?.("alt") : null) ??
        undefined;

      return {
        tag,
        type: (el.getAttribute?.("type") ?? el.type ?? "").toLowerCase() || undefined,
        id: el.id || undefined,
        name: el.getAttribute?.("name") ?? el.name ?? undefined,
        className: getCls(el) || undefined,
        placeholder: el.getAttribute?.("placeholder") ?? el.placeholder ?? undefined,
        ariaLabel: ariaOrAlt,
        labelText: labelText || undefined,
        text: (el.innerText ?? el.textContent ?? "").trim().slice(0, 120) || undefined,
        autocomplete: el.getAttribute?.("autocomplete") ?? el.autocomplete ?? undefined,
        ancestorSignals,
        iframeSrc: iframeSrc || undefined,
      };
    });

    return isCaptchaOrOtpElementMeta(meta);
  } catch {
    return { blocked: false };
  }
}

async function checkActiveElementForCaptchaOrOtp(page: Page): Promise<CaptchaOrOtpCheckResult> {
  try {
    const meta: CaptchaOrOtpTargetMeta | null = await page.evaluate(() => {
      const g = globalThis as unknown as Partial<DomEvalGlobal>;
      const el = g.document?.activeElement;
      if (!el || el.tagName?.toLowerCase() === "body") return null;

      const getCls = (item: DomEvalElement): string => {
        if (typeof item.className === "string") return item.className;
        return item.className?.baseVal ?? "";
      };

      const ancestorSignals: string[] = [];
      let parent = el.parentElement ?? null;
      let depth = 0;
      while (parent && depth < 4) {
        const parts = [
          parent.id ?? "",
          getCls(parent),
          parent.getAttribute?.("aria-label") ?? "",
          parent.getAttribute?.("data-captcha") ? "data-captcha" : "",
        ].filter(Boolean);
        if (parts.length > 0) ancestorSignals.push(parts.join(" "));
        parent = parent.parentElement ?? null;
        depth += 1;
      }

      const tag = el.tagName?.toLowerCase();
      const rawSrc =
        tag === "iframe" || tag === "img" ? el.getAttribute?.("src") ?? undefined : undefined;
      const insideSubframe = Boolean(g.window && g.window.top && g.window !== g.window.top);
      const iframeSrc = rawSrc ?? (insideSubframe ? g.window?.location?.href : undefined);
      const ariaOrAlt =
        el.getAttribute?.("aria-label") ??
        (tag === "img" ? el.getAttribute?.("alt") : null) ??
        undefined;

      return {
        tag,
        type: (el.getAttribute?.("type") ?? el.type ?? "").toLowerCase() || undefined,
        id: el.id || undefined,
        name: el.getAttribute?.("name") ?? el.name ?? undefined,
        className: getCls(el) || undefined,
        placeholder: el.getAttribute?.("placeholder") ?? el.placeholder ?? undefined,
        ariaLabel: ariaOrAlt,
        autocomplete: el.getAttribute?.("autocomplete") ?? el.autocomplete ?? undefined,
        ancestorSignals,
        iframeSrc: iframeSrc || undefined,
      };
    });

    return meta ? isCaptchaOrOtpElementMeta(meta) : { blocked: false };
  } catch {
    return { blocked: false };
  }
}

function buildCaptchaOtpRefusal(
  check: CaptchaOrOtpCheckResult,
  strategyUsed: TargetStrategy | undefined,
  startedAt: number,
): ActionExecutionResult {
  const reason = check.reason ?? "captcha";
  return ActionExecutionResultSchema.parse({
    ok: false,
    strategyUsed,
    error: `Refused (${reason}): Karta never clicks, fills, or bypasses CAPTCHA/OTP controls.`,
    handover: {
      detected: true,
      reason,
      message: HANDOVER_MESSAGES[reason],
      matchedSignals: [check.signal ?? reason],
    },
    durationMs: Date.now() - startedAt,
  });
}

interface SelectOptionEntry {
  value: string;
  label: string;
  index?: number;
}

const DEFAULT_CUSTOM_DROPDOWN_OPTION_SELECTORS: readonly string[] = [
  '[role="option"]',
  ".ui-dropdown-item",
  ".p-dropdown-item",
  ".ui-autocomplete-list-item",
  ".p-autocomplete-item",
];

function findBestOptionMatch(
  options: readonly SelectOptionEntry[],
  desired: string,
): SelectOptionEntry | undefined {
  const trimmed = desired.trim();
  const lower = trimmed.toLowerCase();

  const exactVal = options.find((o) => o.value === trimmed);
  if (exactVal) return exactVal;

  const exactLabel = options.find((o) => o.label === trimmed);
  if (exactLabel) return exactLabel;

  const ciMatch = options.find(
    (o) => o.value.toLowerCase() === lower || o.label.toLowerCase() === lower,
  );
  if (ciMatch) return ciMatch;

  // Match dom-observer's `"value (label)"` format (or reversed `"label (value)"`),
  // e.g. `"laptops (Laptops)"`, `"price_asc (Price: Low to High)"`, `"CC (AC Chair Car (CC))"`.
  const combinedMatch = options.find((o) => {
    const v = o.value.toLowerCase();
    const l = o.label.toLowerCase();
    return lower === `${v} (${l})` || lower === `${l} (${v})`;
  });
  if (combinedMatch) return combinedMatch;

  // Match desired code against parenthetical abbreviation inside option labels
  // (e.g. desired "3A" -> "AC 3 Tier (3A)", desired "SL" -> "Sleeper (SL)").
  const optionParenCodeMatches = options.filter((o) => {
    const m = o.label.match(/\(([^()]+)\)/g);
    if (!m) return false;
    return m.some((group) => group.slice(1, -1).trim().toLowerCase() === lower);
  });
  if (optionParenCodeMatches.length === 1 && optionParenCodeMatches[0]) {
    return optionParenCodeMatches[0];
  }

  const parenParts = trimmed.match(/^([^(]+?)\s*\((.+)\)$/);
  if (parenParts?.[1] && parenParts[2]) {
    const head = parenParts[1].trim().toLowerCase();
    const inner = parenParts[2].trim().toLowerCase();
    const parenMatch = options.find((o) => {
      const v = o.value.toLowerCase();
      const l = o.label.toLowerCase();
      return v === head || l === head || v === inner || l === inner;
    });
    if (parenMatch) return parenMatch;
  }

  const startsMatch = options.filter(
    (o) => o.value.toLowerCase().startsWith(lower) || o.label.toLowerCase().startsWith(lower),
  );
  if (startsMatch.length === 1 && startsMatch[0]) return startsMatch[0];

  const containsMatch = options.filter(
    (o) => o.value.toLowerCase().includes(lower) || o.label.toLowerCase().includes(lower),
  );
  if (containsMatch.length === 1 && containsMatch[0]) return containsMatch[0];

  const reverseContainsMatch = options.filter((o) => {
    const v = o.value.toLowerCase();
    const l = o.label.toLowerCase();
    return (v.length >= 2 && lower.includes(v)) || (l.length >= 2 && lower.includes(l));
  });
  if (reverseContainsMatch.length === 1 && reverseContainsMatch[0]) return reverseContainsMatch[0];

  return undefined;
}

async function selectFromExtractedOptions(
  locator: Locator,
  options: readonly SelectOptionEntry[],
  desired: string,
  timeoutMs: number,
): Promise<void> {
  const matched = findBestOptionMatch(options, desired);
  if (matched) {
    await locator.selectOption({ value: matched.value }, { timeout: timeoutMs });
    return;
  }

  const validList = options.map((o) => o.value || o.label).join(", ");
  throw new Error(`Option "${desired}" not found in <select>. Valid options: ${validList}`);
}

async function selectCustomDropdownOption(
  page: Page,
  locator: Locator,
  desired: string,
  timeoutMs: number,
  actionHints?: SiteActionHints,
): Promise<void> {
  // If targeting a host wrapper (e.g. <p-dropdown id="journeyClass">), prefer its inner trigger.
  let trigger = locator;
  const hasInnerTrigger = await locator
    .evaluate((node) => {
      const el = node as unknown as DomEvalElement;
      const tag = (el.tagName ?? "").toLowerCase();
      return tag.startsWith("p-") || tag.includes("-");
    })
    .catch(() => false);
  if (hasInnerTrigger) {
    const innerSelector = [
      ".ui-dropdown",
      ".p-dropdown",
      '[role="combobox"]',
      '[aria-haspopup="listbox"]',
      ...(actionHints?.dropdownTriggerSelectors ?? []),
    ].join(", ");
    const inner = await findVisibleOrFirstMatch(locator.locator(innerSelector));
    if (inner) {
      trigger = inner;
    }
  }

  await trigger.scrollIntoViewIfNeeded({ timeout: Math.min(timeoutMs, 3_000) }).catch(() => undefined);
  await trigger.click({ timeout: timeoutMs });

  const optionSelectors = Array.from(
    new Set([
      ...DEFAULT_CUSTOM_DROPDOWN_OPTION_SELECTORS,
      ...(actionHints?.dropdownOptionSelectors ?? []),
    ]),
  );
  const combinedOptionSelector = optionSelectors.join(", ");

  const deadline = Date.now() + Math.min(timeoutMs, 2_500);
  let visibleOptions: Array<{ locator: Locator; entry: SelectOptionEntry }> = [];

  while (Date.now() < deadline) {
    const candidates = page.locator(combinedOptionSelector);
    const count = await candidates.count().catch(() => 0);
    const collected: Array<{ locator: Locator; entry: SelectOptionEntry }> = [];
    const limit = Math.min(count, 60);
    for (let i = 0; i < limit; i += 1) {
      const optLoc = candidates.nth(i);
      const isVis = await optLoc.isVisible().catch(() => false);
      if (!isVis) continue;
      const meta = await optLoc
        .evaluate((node) => {
          const el = node as unknown as DomEvalElement;
          const disabled =
            Boolean(el.disabled) ||
            el.getAttribute?.("aria-disabled") === "true" ||
            Boolean(el.matches?.(".ui-state-disabled, .p-disabled"));
          const label = ((el.innerText ?? el.textContent ?? "") || "")
            .replace(/\s+/g, " ")
            .trim();
          const dataVal =
            el.getAttribute?.("data-value") ?? el.getAttribute?.("value") ?? "";
          return { disabled, label, dataVal: dataVal.trim() };
        })
        .catch(() => null);
      if (!meta || meta.disabled || !meta.label) continue;
      collected.push({
        locator: optLoc,
        entry: {
          value: meta.dataVal || meta.label,
          label: meta.label,
          index: collected.length,
        },
      });
    }
    if (collected.length > 0) {
      visibleOptions = collected;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }

  if (visibleOptions.length === 0) {
    await page.keyboard.press("Escape").catch(() => undefined);
    throw new Error(
      `Custom dropdown opened for "${desired}", but no visible option items were found.`,
    );
  }

  const matched = findBestOptionMatch(
    visibleOptions.map((o) => o.entry),
    desired,
  );
  if (!matched || matched.index === undefined || !visibleOptions[matched.index]) {
    await page.keyboard.press("Escape").catch(() => undefined);
    const validList = visibleOptions.map((o) => o.entry.label).join(", ");
    throw new Error(`Option "${desired}" not found in dropdown. Valid options: ${validList}`);
  }

  const chosen = visibleOptions[matched.index]!.locator;
  const optSafety = await checkLocatorForCaptchaOrOtp(chosen);
  if (optSafety.blocked) {
    throw new Error(`Refused (${optSafety.reason ?? "captcha"}): target option is a CAPTCHA/OTP control.`);
  }
  await chosen.scrollIntoViewIfNeeded({ timeout: Math.min(timeoutMs, 2_000) }).catch(() => undefined);
  await chosen.click({ timeout: timeoutMs });
}

async function selectSmartOption(
  page: Page,
  locator: Locator,
  desired: string,
  timeoutMs: number,
  actionHints?: SiteActionHints,
): Promise<void> {
  const tagInfo = await locator
    .evaluate((node) => {
      const el = node as unknown as DomEvalElement;
      const tag = (el.tagName ?? "").toLowerCase();
      if (tag === "select" && el.options) {
        return {
          isNativeSelect: true as const,
          options: Array.from(el.options).map((o) => ({
            value: o.value,
            label: (o.textContent ?? "").replace(/\s+/g, " ").trim(),
          })),
        };
      }
      return { isNativeSelect: false as const, options: null };
    })
    .catch(() => ({ isNativeSelect: false as const, options: null }));

  if (tagInfo.isNativeSelect && tagInfo.options && tagInfo.options.length > 0) {
    await selectFromExtractedOptions(locator, tagInfo.options, desired, timeoutMs);
    return;
  }

  if (tagInfo.isNativeSelect) {
    await locator.selectOption(desired, { timeout: timeoutMs });
    return;
  }

  await selectCustomDropdownOption(page, locator, desired, timeoutMs, actionHints);
}

async function waitForCondition(page: Page, cond: string, timeoutMs: number): Promise<void> {
  const trimmed = cond.trim();
  const lower = trimmed.toLowerCase();

  if (lower === "load" || lower === "domcontentloaded" || lower === "networkidle") {
    await page.waitForLoadState(lower, { timeout: timeoutMs });
    return;
  }

  const msMatch = trimmed.match(/^(\d+)\s*ms$/i);
  if (msMatch && msMatch[1]) {
    const waitMs = Math.min(Number(msMatch[1]), 5_000);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return;
  }

  const secMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?$/i);
  if (secMatch && secMatch[1]) {
    const waitMs = Math.min(Math.round(Number(secMatch[1]) * 1_000), 5_000);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return;
  }

  if (lower === "dom_changed" || lower === "dom" || lower === "idle" || lower === "ready") {
    await page.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 2_500) }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 600));
    return;
  }

  if (lower.startsWith("url:")) {
    const fragment = trimmed.slice(4).trim();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (page.url().toLowerCase().includes(fragment.toLowerCase())) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for URL to contain "${fragment}" (current: ${page.url()})`);
  }

  if (lower.startsWith("selector:") || lower.startsWith("css:")) {
    const sel = trimmed.slice(trimmed.indexOf(":") + 1).trim();
    await page.locator(sel).first().waitFor({ state: "visible", timeout: timeoutMs });
    return;
  }

  if (lower.startsWith("ref:")) {
    const ref = trimmed.slice(4).trim();
    if (!DOM_REF_RE.test(ref)) {
      throw new Error(`Invalid DOM ref "${ref}" in wait_for condition (expected "@e1".."@eN").`);
    }
    await page
      .locator(`[data-karta-ref="${ref}"]`)
      .first()
      .waitFor({ state: "visible", timeout: timeoutMs });
    return;
  }

  if (DOM_REF_RE.test(trimmed)) {
    await page
      .locator(`[data-karta-ref="${trimmed}"]`)
      .first()
      .waitFor({ state: "visible", timeout: timeoutMs });
    return;
  }

  if (
    !lower.startsWith("text:") &&
    (looksLikeCssSelector(trimmed) || /^(input|button|form|table|select|textarea|dialog|main)$/i.test(trimmed))
  ) {
    await page.locator(trimmed).first().waitFor({ state: "visible", timeout: timeoutMs });
    return;
  }

  const textTarget = lower.startsWith("text:") ? trimmed.slice(5).trim() : trimmed;
  await page.getByText(textTarget, { exact: false }).first().waitFor({
    state: "visible",
    timeout: timeoutMs,
  });
}

async function settleAfterClick(
  page: Page,
  urlBefore: string,
  opts?: { postClickSettleMs?: number; expectAsyncUpdate?: boolean; expectNetworkRefresh?: boolean },
): Promise<void> {
  // Brief yield so onclick="window.location.href=..." or Angular/SPA handlers can initiate navigation/XHRs.
  const baseYield = opts?.expectAsyncUpdate ? 550 : 60;
  const yieldMs = Math.min(Math.max(baseYield, opts?.postClickSettleMs ?? 0), 5_000);
  await new Promise((resolve) => setTimeout(resolve, yieldMs));
  if (page.url() !== urlBefore) {
    await page.waitForLoadState("domcontentloaded", { timeout: 3_000 }).catch(() => undefined);
    // SPA pushState transitions (e.g. Angular train-list fetch) fire after domcontentloaded is already complete.
    await page.waitForLoadState("networkidle", { timeout: 2_500 }).catch(() => undefined);
  } else if (opts?.expectNetworkRefresh) {
    await page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => undefined);
  } else {
    // Also wait briefly if a navigation event started immediately after click.
    await page.waitForLoadState("domcontentloaded", { timeout: 500 }).catch(() => undefined);
  }
}

/**
 * Resolves off-screen / CSS-styled checkbox or radio inputs (e.g. `.css-checkbox` positioned at
 * `x: -9900`, or PrimeNG `.ui-chkbox` / `.p-checkbox`) to their visible clickable `<label>` or box.
 */
async function resolveVisibleCheckboxClickTarget(
  page: Page,
  locator: Locator,
): Promise<Locator> {
  const info = await locator
    .evaluate((node) => {
      const el = node as unknown as DomEvalElement;
      const tag = (el.tagName ?? "").toLowerCase();
      const type = (el.getAttribute?.("type") ?? el.type ?? "").toLowerCase();
      if (tag !== "input" || (type !== "checkbox" && type !== "radio")) {
        return null;
      }
      const rect = el.getBoundingClientRect();
      const right = rect.right ?? rect.x + rect.width;
      const left = rect.left ?? rect.x;
      const bottom = rect.bottom ?? rect.y + rect.height;
      const offscreenOrStyled =
        right <= 0 ||
        left < -50 ||
        bottom <= 0 ||
        rect.width <= 2 ||
        rect.height <= 2 ||
        Boolean(el.matches?.(".css-checkbox, .css-radio")) ||
        Boolean(el.closest(".ui-chkbox, .p-checkbox"));
      if (!offscreenOrStyled) return null;
      if (el.closest(".ui-chkbox, .p-checkbox")) return { kind: "primeng" as const };
      if (el.id) return { kind: "label_for" as const, id: el.id };
      if (el.closest("label")) return { kind: "wrapping_label" as const };
      return null;
    })
    .catch(() => null);

  if (!info) return locator;

  if (info.kind === "primeng") {
    const box = await findVisibleOrFirstMatch(
      locator.locator(
        "xpath=ancestor::*[contains(@class,'ui-chkbox') or contains(@class,'p-checkbox')][1]//*[contains(@class,'ui-chkbox-box') or contains(@class,'p-checkbox-box')]",
      ),
    );
    if (box) return box;
  } else if (info.kind === "label_for") {
    const esc = info.id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const lbl = await findVisibleOrFirstMatch(page.locator(`label[for="${esc}"]`));
    if (lbl) return lbl;
  } else if (info.kind === "wrapping_label") {
    const lbl = await findVisibleOrFirstMatch(locator.locator("xpath=ancestor::label[1]"));
    if (lbl) return lbl;
  }

  return locator;
}

function resolveHintsForUrl(
  url: string,
  options: ExecuteActionOptions,
  preferResolver = false,
): SiteDriverHints | undefined {
  if (preferResolver && options.siteHintsResolver) {
    return options.siteHintsResolver(url) ?? options.siteHints;
  }
  return options.siteHints ?? options.siteHintsResolver?.(url);
}

/**
 * Unwraps Angular/PrimeNG host wrapper elements (e.g. `<p-autocomplete id="origin">`,
 * `<p-calendar id="jDate">`) to their visible inner `<input>` / `<textarea>` for `type` actions.
 */
async function resolveEditableInputLocator(locator: Locator): Promise<Locator> {
  const isDirectlyEditable = await locator
    .evaluate((node) => {
      const el = node as unknown as DomEvalElement;
      const tag = (el.tagName ?? "").toLowerCase();
      if (tag === "textarea") return true;
      if (tag === "input") {
        const type = (el.getAttribute?.("type") ?? el.type ?? "text").toLowerCase();
        return !["hidden", "checkbox", "radio", "button", "submit", "reset", "image"].includes(type);
      }
      const ce = el.getAttribute?.("contenteditable");
      return Boolean(el.isContentEditable) || (ce !== null && ce !== undefined && ce.toLowerCase() !== "false");
    })
    .catch(() => true);

  if (isDirectlyEditable) {
    return locator;
  }

  const innerInput = await findVisibleOrFirstMatch(
    locator.locator(
      'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea',
    ),
  );
  return innerInput ?? locator;
}

interface TargetFieldVaultMeta {
  tag: string;
  type: string;
  isPassword: boolean;
  isContentEditable: boolean;
  frameOrigin?: string;
  bbox?: RedactionBox;
}

function extractOriginFromPageUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

async function inspectTargetFieldForVault(locator: Locator): Promise<TargetFieldVaultMeta> {
  return locator.evaluate((node) => {
    const el = node as unknown as DomEvalElement;
    const tag = (el.tagName ?? "").toLowerCase();
    const propType = typeof el.type === "string" ? el.type.toLowerCase().trim() : "";
    const attrType = (el.getAttribute?.("type") ?? "").toLowerCase().trim();
    const effectiveType = propType || attrType;
    const rawCe = el.getAttribute?.("contenteditable");
    const isContentEditable =
      Boolean(el.isContentEditable) ||
      (rawCe !== null && rawCe !== undefined && rawCe.toLowerCase().trim() !== "false");
    const isPassword = tag === "input" && effectiveType === "password" && !isContentEditable;
    const frameOrigin = el.ownerDocument?.defaultView?.location?.origin || undefined;
    const rect = el.getBoundingClientRect?.();
    const bbox =
      rect && rect.width > 0 && rect.height > 0
        ? {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.max(0, Math.round(rect.width)),
            height: Math.max(0, Math.round(rect.height)),
          }
        : undefined;
    return {
      tag,
      type: effectiveType,
      isPassword,
      isContentEditable,
      frameOrigin,
      bbox,
    };
  });
}

function scrubErrorSecrets(
  message: string,
  resolvedVaultSecrets: ReadonlyMap<string, string>,
  options: ExecuteActionOptions,
): string {
  const combinedVault = new Map<string, string>();
  if (options.activeVaultSecrets) {
    if (options.activeVaultSecrets instanceof Map) {
      for (const [k, v] of options.activeVaultSecrets.entries()) {
        combinedVault.set(k, v);
      }
    } else {
      for (const [k, v] of Object.entries(options.activeVaultSecrets)) {
        combinedVault.set(k, v);
      }
    }
  }
  for (const [k, v] of resolvedVaultSecrets.entries()) {
    combinedVault.set(k, v);
  }
  return redactTextWithSecrets(message, options.activeSecrets, combinedVault).text;
}

async function executeVaultTypeAction(params: {
  page: Page;
  locator: Locator;
  strategyUsed: TargetStrategy;
  text: string;
  timeoutMs: number;
  startedAt: number;
  resolvedVaultSecrets: Map<string, string>;
  options: ExecuteActionOptions;
}): Promise<ActionExecutionResult> {
  const { page, locator, strategyUsed, text, timeoutMs, startedAt, resolvedVaultSecrets, options } = params;
  const vaultKeys = extractVaultTokenKeys(text);
  const strippedVaultTokens = text.replace(new RegExp(VAULT_TOKEN_PATTERN.source, "g"), "");
  if (vaultKeys.length === 0 || ANY_VAULT_TEMPLATE_PREFIX_RE.test(strippedVaultTokens)) {
    return ActionExecutionResultSchema.parse({
      ok: false,
      strategyUsed,
      error: "Refused invalid {{vault:...}} token syntax in type action.",
      durationMs: Date.now() - startedAt,
    });
  }

  const rawPageUrl = page.url();
  const currentOrigin = extractOriginFromPageUrl(rawPageUrl);
  if (!currentOrigin) {
    return ActionExecutionResultSchema.parse({
      ok: false,
      strategyUsed,
      error: `Vault key '${vaultKeys[0]}' is not bound to origin '${rawPageUrl || "(unknown)"}'`,
      durationMs: Date.now() - startedAt,
    });
  }

  if (!options.vaultResolver) {
    return ActionExecutionResultSchema.parse({
      ok: false,
      strategyUsed,
      error: `Vault resolver is not configured — refused to resolve vault key '${vaultKeys[0]}'`,
      durationMs: Date.now() - startedAt,
    });
  }

  // Domain-binding check (§5.2): resolve ONLY via VaultResolver for the live page origin.
  for (const key of vaultKeys) {
    let resolution;
    try {
      resolution = await options.vaultResolver.resolveForTarget(key, currentOrigin);
    } catch {
      return ActionExecutionResultSchema.parse({
        ok: false,
        strategyUsed,
        error: `Vault key '${key}' is not bound to origin '${currentOrigin}'`,
        durationMs: Date.now() - startedAt,
      });
    }

    if (
      !resolution ||
      !resolution.allowed ||
      typeof resolution.value !== "string" ||
      resolution.value.length === 0
    ) {
      const reasonMsg =
        resolution?.reason === "not_found"
          ? `Vault key '${key}' not found in vault`
          : `Vault key '${key}' is not bound to origin '${currentOrigin}'`;
      return ActionExecutionResultSchema.parse({
        ok: false,
        strategyUsed,
        error: reasonMsg,
        durationMs: Date.now() - startedAt,
      });
    }

    resolvedVaultSecrets.set(key, resolution.value);
  }

  // Password-field & frame-origin guard (§5.2): verify target frame matches resolved origin and refuse visible non-password inputs unless T2 allowVisibleVaultField is set.
  const fieldMeta = await inspectTargetFieldForVault(locator);
  if (fieldMeta.frameOrigin && fieldMeta.frameOrigin !== currentOrigin) {
    return ActionExecutionResultSchema.parse({
      ok: false,
      strategyUsed,
      error: `Vault key '${vaultKeys[0]}' is not bound to origin '${fieldMeta.frameOrigin}'`,
      durationMs: Date.now() - startedAt,
    });
  }
  if (!fieldMeta.isPassword && !options.allowVisibleVaultField) {
    const fieldDesc = fieldMeta.isContentEditable
      ? `${fieldMeta.tag}[contenteditable]`
      : fieldMeta.type
        ? `${fieldMeta.tag}[type="${fieldMeta.type}"]`
        : fieldMeta.tag || "element";
    return ActionExecutionResultSchema.parse({
      ok: false,
      strategyUsed,
      error: `Refused to type vault key '${vaultKeys[0]}' into visible non-password field (${fieldDesc}) without T2 approval (allowVisibleVaultField: true)`,
      durationMs: Date.now() - startedAt,
    });
  }

  const resolvedText = text.replace(
    new RegExp(VAULT_TOKEN_PATTERN.source, "g"),
    (_match, key: string) => resolvedVaultSecrets.get(key) ?? "",
  );

  // Tag target element before typing so screenshot blackout covers it immediately.
  await locator
    .evaluate((node) => {
      (node as unknown as Partial<DomEvalElement>).setAttribute?.("data-karta-secret-field", "1");
    })
    .catch(() => undefined);

  await locator.fill(resolvedText, { timeout: timeoutMs });

  await locator
    .evaluate((node) => {
      (node as unknown as Partial<DomEvalElement>).setAttribute?.("data-karta-secret-field", "1");
    })
    .catch(() => undefined);

  const liveBox = await locator.boundingBox().catch(() => null);
  const bbox: RedactionBox | undefined =
    liveBox && liveBox.width > 0 && liveBox.height > 0
      ? {
          x: Math.round(liveBox.x),
          y: Math.round(liveBox.y),
          width: Math.max(0, Math.round(liveBox.width)),
          height: Math.max(0, Math.round(liveBox.height)),
        }
      : fieldMeta.bbox;

  for (const [key, value] of resolvedVaultSecrets.entries()) {
    options.onVaultSecretTyped?.({
      key,
      value,
      origin: currentOrigin,
      bbox: bbox ? { ...bbox, label: key } : undefined,
    });
  }

  return ActionExecutionResultSchema.parse({
    ok: true,
    strategyUsed,
    durationMs: Date.now() - startedAt,
  });
}

/**
 * Executes a unified Karta browser action against a Playwright Page with
 * multi-strategy target resolution, domain-bound `{{vault:key}}` resolution,
 * and defense-in-depth CAPTCHA/OTP refusal.
 */
export async function executeBrowserAction(
  page: Page,
  action: KartaAction,
  options: ExecuteActionOptions = {},
): Promise<ActionExecutionResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
  const navigationTimeoutMs = options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
  const resolvedVaultSecrets = new Map<string, string>();

  try {
    const activeHints = resolveHintsForUrl(page.url(), options);
    const actionHints = activeHints?.actions;

    switch (action.type) {
      case "observe": {
        const observation = await observePage(page, {
          ...options.observeDefaults,
          includeScreenshot: action.includeScreenshot ?? options.observeDefaults?.includeScreenshot,
          activeSecrets: options.activeSecrets ?? options.observeDefaults?.activeSecrets,
          activeVaultSecrets:
            options.activeVaultSecrets ?? options.observeDefaults?.activeVaultSecrets,
          ignoreLoginWall: options.ignoreLoginWall ?? options.observeDefaults?.ignoreLoginWall,
          siteHints: activeHints ?? options.observeDefaults?.siteHints,
        });
        return ActionExecutionResultSchema.parse({
          ok: true,
          observation,
          handover: observation.handoverDetected,
          durationMs: Date.now() - startedAt,
        });
      }

      case "navigate": {
        const validated = validateNavigationUrl(action.url);
        await page.goto(validated.toString(), {
          waitUntil: "domcontentloaded",
          timeout: navigationTimeoutMs,
        });
        const postNavHints = resolveHintsForUrl(page.url(), options, true);
        const rawHandover = await detectHandover(page, undefined, {
          ignoreLoginWall: options.ignoreLoginWall,
          siteHandoverHints: postNavHints?.handover,
        });
        const handover = rawHandover
          ? {
              ...rawHandover,
              message: scrubErrorSecrets(rawHandover.message, resolvedVaultSecrets, options),
              matchedSignals: rawHandover.matchedSignals.map((sig) =>
                scrubErrorSecrets(sig, resolvedVaultSecrets, options),
              ),
            }
          : undefined;
        return ActionExecutionResultSchema.parse({
          ok: true,
          handover,
          durationMs: Date.now() - startedAt,
        });
      }

      case "click": {
        const { locator, strategyUsed } = await resolveTargetLocator(
          page,
          action.target,
          options.resolvedTarget,
          Math.min(timeoutMs, 3_000),
        );
        const safetyCheck = await checkLocatorForCaptchaOrOtp(locator);
        if (safetyCheck.blocked) {
          return buildCaptchaOtpRefusal(safetyCheck, strategyUsed, startedAt);
        }

        // Proactively redirect off-screen styled checkboxes (e.g. x: -9900 `.css-checkbox`) to their visible label.
        const clickTarget = await resolveVisibleCheckboxClickTarget(page, locator);
        if (clickTarget !== locator) {
          const redirectedSafety = await checkLocatorForCaptchaOrOtp(clickTarget);
          if (redirectedSafety.blocked) {
            return buildCaptchaOtpRefusal(redirectedSafety, strategyUsed, startedAt);
          }
        }

        const clickHintMeta = await clickTarget
          .evaluate((node) => {
            const el = node as unknown as DomEvalElement;
            const tag = (el.tagName ?? "").toLowerCase();
            const type = (el.getAttribute?.("type") ?? el.type ?? "").toLowerCase();
            const txt = ((el.innerText ?? el.textContent ?? "") || "").trim();
            const isPreAvlOrRefresh =
              Boolean(el.matches?.(".pre-avl")) ||
              Boolean(el.closest(".pre-avl")) ||
              /\brefresh\b/i.test(txt);
            const isSubmitOrSearch =
              (tag === "button" && type === "submit") ||
              (tag === "input" && type === "submit") ||
              /\bsearch\b/i.test(txt);
            return { isPreAvlOrRefresh, isSubmitOrSearch };
          })
          .catch(() => ({ isPreAvlOrRefresh: false, isSubmitOrSearch: false }));

        const urlBefore = page.url();
        await clickTarget
          .scrollIntoViewIfNeeded({ timeout: Math.min(timeoutMs, 3_000) })
          .catch(() => undefined);
        try {
          await clickTarget.click({ timeout: timeoutMs });
        } catch (clickErr) {
          const clickMsg = clickErr instanceof Error ? clickErr.message : String(clickErr);
          // Fallback for styled checkboxes/radios where a visual box or <label> overlays or offsets the <input>.
          if (/intercepts pointer events|outside of the viewport/i.test(clickMsg)) {
            const checkboxWrapper = await locator
              .evaluate((node) => {
                const el = node as unknown as DomEvalElement;
                const tag = (el.tagName ?? "").toLowerCase();
                const type = (el.getAttribute?.("type") ?? el.type ?? "").toLowerCase();
                if (tag !== "input" || (type !== "checkbox" && type !== "radio")) return null;
                if (el.closest(".ui-chkbox, .p-checkbox")) return "primeng_checkbox";
                if (el.id) return `label_for:${el.id}`;
                if (el.closest("label")) return "wrapping_label";
                return null;
              })
              .catch(() => null);

            if (checkboxWrapper === "primeng_checkbox") {
              const box = locator
                .locator(
                  "xpath=ancestor::*[contains(@class,'ui-chkbox') or contains(@class,'p-checkbox')][1]//*[contains(@class,'ui-chkbox-box') or contains(@class,'p-checkbox-box')]",
                )
                .first();
              await box.click({ timeout: timeoutMs });
            } else if (checkboxWrapper?.startsWith("label_for:")) {
              const id = checkboxWrapper
                .slice("label_for:".length)
                .replace(/\\/g, "\\\\")
                .replace(/"/g, '\\"');
              await page.locator(`label[for="${id}"]`).first().click({ timeout: timeoutMs });
            } else if (checkboxWrapper === "wrapping_label") {
              await locator.locator("xpath=ancestor::label[1]").click({ timeout: timeoutMs });
            } else {
              throw clickErr;
            }
          } else {
            throw clickErr;
          }
        }
        await settleAfterClick(page, urlBefore, {
          postClickSettleMs: actionHints?.postClickSettleMs,
          expectAsyncUpdate: clickHintMeta.isSubmitOrSearch,
          expectNetworkRefresh: clickHintMeta.isPreAvlOrRefresh,
        });

        return ActionExecutionResultSchema.parse({
          ok: true,
          strategyUsed,
          durationMs: Date.now() - startedAt,
        });
      }

      case "type": {
        const { locator: rawLocator, strategyUsed } = await resolveTargetLocator(
          page,
          action.target,
          options.resolvedTarget,
          Math.min(timeoutMs, 3_000),
        );
        const locator = await resolveEditableInputLocator(rawLocator);
        const safetyCheck = await checkLocatorForCaptchaOrOtp(locator);
        if (safetyCheck.blocked) {
          return buildCaptchaOtpRefusal(safetyCheck, strategyUsed, startedAt);
        }

        if (ANY_VAULT_TEMPLATE_PREFIX_RE.test(action.text)) {
          return executeVaultTypeAction({
            page,
            locator,
            strategyUsed,
            text: action.text,
            timeoutMs,
            startedAt,
            resolvedVaultSecrets,
            options,
          });
        }

        await locator
          .scrollIntoViewIfNeeded({ timeout: Math.min(timeoutMs, 3_000) })
          .catch(() => undefined);

        const widgetKind = await locator
          .evaluate(
            (
              node,
              selectors: {
                autocompleteInputSelectors: string[];
                dateInputSelectors: string[];
              },
            ) => {
              const el = node as unknown as DomEvalElement;
              const safeMatchesAny = (list: readonly string[]): boolean => {
                for (const sel of list) {
                  try {
                    if (el.matches?.(sel) || el.closest(sel)) return true;
                  } catch {
                    // Ignore invalid selector.
                  }
                }
                return false;
              };
              const type = (el.getAttribute?.("type") ?? el.type ?? "").toLowerCase();
              const role = (el.getAttribute?.("role") ?? "").toLowerCase();
              const ariaAuto = (el.getAttribute?.("aria-autocomplete") ?? "").toLowerCase();
              const ariaPopup = (el.getAttribute?.("aria-haspopup") ?? "").toLowerCase();

              const isDateInput =
                type !== "date" &&
                (Boolean(el.closest("p-calendar, .ui-calendar, .p-calendar")) ||
                  safeMatchesAny(selectors.dateInputSelectors));

              const isAutocompleteInput =
                role === "searchbox" ||
                role === "combobox" ||
                (ariaAuto !== "" && ariaAuto !== "none") ||
                ariaPopup === "listbox" ||
                Boolean(el.closest("p-autocomplete, .ui-autocomplete, .p-autocomplete")) ||
                safeMatchesAny(selectors.autocompleteInputSelectors);

              return { isDateInput, isAutocompleteInput };
            },
            {
              autocompleteInputSelectors: actionHints?.autocompleteInputSelectors ?? [],
              dateInputSelectors: actionHints?.dateInputSelectors ?? [],
            },
          )
          .catch(() => ({ isDateInput: false, isAutocompleteInput: false }));

        if (widgetKind.isDateInput) {
          // PrimeNG / Angular <p-calendar> inputs revert or wipe Playwright `.fill()` on blur.
          // Real keystrokes + Tab persist reliably across Angular form controls and close the overlay.
          await locator.click({ timeout: timeoutMs });
          await page.keyboard.press("Control+a").catch(() => undefined);
          await page.keyboard.press("Backspace").catch(() => undefined);
          await locator.pressSequentially(action.text, { delay: 25, timeout: timeoutMs });
          await page.keyboard.press("Tab").catch(() => undefined);
          await page.waitForTimeout(150);
        } else if (widgetKind.isAutocompleteInput) {
          await locator.click({ timeout: timeoutMs });
          await page.keyboard.press("Control+a").catch(() => undefined);
          await page.keyboard.press("Backspace").catch(() => undefined);
          await locator.fill(action.text, { timeout: timeoutMs });
          const settleMs = Math.min(Math.max(actionHints?.autocompleteSettleMs ?? 700, 0), 5_000);
          if (settleMs > 0) {
            const optionSelector = Array.from(
              new Set([
                ...DEFAULT_CUSTOM_DROPDOWN_OPTION_SELECTORS,
                ...(actionHints?.dropdownOptionSelectors ?? []),
              ]),
            ).join(", ");
            const deadline = Date.now() + settleMs;
            while (Date.now() < deadline) {
              const hasRealVisibleOption = await page
                .evaluate((sel: string) => {
                  const g = globalThis as unknown as DomEvalGlobal;
                  const doc = g.document;
                  const win = g.window;
                  for (const node of Array.from(doc.querySelectorAll(sel))) {
                    if (node.hidden || node.getAttribute("aria-hidden") === "true") continue;
                    const style = win.getComputedStyle(node);
                    if (style.display === "none" || style.visibility === "hidden") continue;
                    const rect = node.getBoundingClientRect();
                    if (rect.width <= 0 || rect.height <= 0) continue;
                    const txt = ((node.innerText ?? node.textContent ?? "") || "").trim();
                    if (txt && !/^-{2,}.*-{2,}$/.test(txt)) {
                      return true;
                    }
                  }
                  return false;
                }, optionSelector)
                .catch(() => false);
              if (hasRealVisibleOption) break;
              await new Promise((resolve) => setTimeout(resolve, 80));
            }
          }
        } else {
          await locator.fill(action.text, { timeout: timeoutMs });
        }

        return ActionExecutionResultSchema.parse({
          ok: true,
          strategyUsed,
          durationMs: Date.now() - startedAt,
        });
      }

      case "select": {
        const { locator, strategyUsed } = await resolveTargetLocator(
          page,
          action.target,
          options.resolvedTarget,
          Math.min(timeoutMs, 3_000),
        );
        const safetyCheck = await checkLocatorForCaptchaOrOtp(locator);
        if (safetyCheck.blocked) {
          return buildCaptchaOtpRefusal(safetyCheck, strategyUsed, startedAt);
        }

        await selectSmartOption(page, locator, action.value, timeoutMs, actionHints);

        return ActionExecutionResultSchema.parse({
          ok: true,
          strategyUsed,
          durationMs: Date.now() - startedAt,
        });
      }

      case "scroll": {
        const delta =
          action.dir === "down"
            ? { dx: 0, dy: 500 }
            : action.dir === "up"
              ? { dx: 0, dy: -500 }
              : action.dir === "right"
                ? { dx: 350, dy: 0 }
                : { dx: -350, dy: 0 };

        await page.evaluate(({ dx, dy }: { dx: number; dy: number }) => {
          (globalThis as unknown as DomEvalGlobal).window.scrollBy(dx, dy);
        }, delta);

        return ActionExecutionResultSchema.parse({
          ok: true,
          durationMs: Date.now() - startedAt,
        });
      }

      case "key": {
        // Defense-in-depth: refuse keyboard input into a focused CAPTCHA/OTP control.
        const activeCheck = await checkActiveElementForCaptchaOrOtp(page);
        if (activeCheck.blocked) {
          return buildCaptchaOtpRefusal(activeCheck, undefined, startedAt);
        }
        const urlBefore = page.url();
        await page.keyboard.press(action.combo);
        if (action.combo.toLowerCase() === "enter") {
          await settleAfterClick(page, urlBefore);
        }
        return ActionExecutionResultSchema.parse({
          ok: true,
          durationMs: Date.now() - startedAt,
        });
      }

      case "wait_for": {
        await waitForCondition(page, action.cond, timeoutMs);
        return ActionExecutionResultSchema.parse({
          ok: true,
          durationMs: Date.now() - startedAt,
        });
      }

      case "handover": {
        return ActionExecutionResultSchema.parse({
          ok: true,
          handover: {
            detected: true,
            reason: action.reason,
            message: action.message || HANDOVER_MESSAGES[action.reason],
            matchedSignals: ["explicit_handover_action"],
          },
          durationMs: Date.now() - startedAt,
        });
      }

      default: {
        return ActionExecutionResultSchema.parse({
          ok: false,
          error: `Action type "${action.type}" is not supported by EdgeBrowserDriver.`,
          durationMs: Date.now() - startedAt,
        });
      }
    }
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = scrubErrorSecrets(rawMessage, resolvedVaultSecrets, options);
    return ActionExecutionResultSchema.parse({
      ok: false,
      error: message,
      durationMs: Date.now() - startedAt,
    });
  }
}

async function computeQuickDomFingerprint(page: Page): Promise<{ url: string; hash: string }> {
  const obs = await observePage(page, {
    maxElements: 60,
    maxTextChars: 1200,
    assignRefs: false,
  });
  return { url: obs.url, hash: obs.domHash ?? "" };
}

async function verifyUrlContains(
  page: Page,
  check: StepVerification,
  deadline: number,
): Promise<StepVerificationResult> {
  const expected = check.value ?? "";
  if (!expected) {
    return StepVerificationResultSchema.parse({
      passed: false,
      type: check.type,
      detail: "url_contains verification requires a non-empty value.",
      actual: page.url(),
    });
  }

  let current = page.url();
  while (true) {
    current = page.url();
    let decoded = current;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      // Keep raw URL if malformed percent-encoding.
    }
    if (
      current.includes(expected) ||
      current.toLowerCase().includes(expected.toLowerCase()) ||
      decoded.toLowerCase().includes(expected.toLowerCase())
    ) {
      return StepVerificationResultSchema.parse({
        passed: true,
        type: check.type,
        detail: `URL contains "${expected}".`,
        actual: current,
      });
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return StepVerificationResultSchema.parse({
    passed: false,
    type: check.type,
    detail: `Expected URL to contain "${expected}", got "${current}".`,
    actual: current,
  });
}

async function verifyTextVisible(
  page: Page,
  check: StepVerification,
  deadline: number,
): Promise<StepVerificationResult> {
  const expected = (check.value ?? "").trim();
  if (!expected) {
    return StepVerificationResultSchema.parse({
      passed: false,
      type: check.type,
      detail: "text_visible verification requires a non-empty value.",
    });
  }
  const expectedLower = expected.toLowerCase();

  let lastExcerpt = "";
  while (true) {
    try {
      const visibleByLocator = await page
        .getByText(expected, { exact: false })
        .first()
        .isVisible()
        .catch(() => false);
      if (visibleByLocator) {
        return StepVerificationResultSchema.parse({
          passed: true,
          type: check.type,
          detail: `Visible text contains "${expected}".`,
        });
      }

      const bodyText = await page
        .evaluate(() => {
          const doc = (globalThis as unknown as DomEvalGlobal).document;
          return ((doc.body?.innerText ?? doc.body?.textContent ?? "") || "")
            .replace(/\s+/g, " ")
            .trim();
        })
        .catch(() => "");

      lastExcerpt = bodyText.slice(0, 200);
      if (bodyText.toLowerCase().includes(expectedLower)) {
        return StepVerificationResultSchema.parse({
          passed: true,
          type: check.type,
          detail: `Page text contains "${expected}".`,
          actual: lastExcerpt,
        });
      }
    } catch {
      // Page may be mid-navigation; retry until deadline.
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return StepVerificationResultSchema.parse({
    passed: false,
    type: check.type,
    detail: `Expected visible text "${expected}" was not found.`,
    actual: lastExcerpt,
  });
}

async function verifyElementVisible(
  page: Page,
  check: StepVerification,
  deadline: number,
): Promise<StepVerificationResult> {
  if (!check.target) {
    return StepVerificationResultSchema.parse({
      passed: false,
      type: check.type,
      detail: "element_visible verification requires a target selector.",
    });
  }

  while (true) {
    try {
      const resolved = await resolveTargetLocator(page, undefined, check.target, 400);
      const visible = await resolved.locator.isVisible().catch(() => false);
      if (visible) {
        return StepVerificationResultSchema.parse({
          passed: true,
          type: check.type,
          detail: `Element visible via strategy "${resolved.strategyUsed}".`,
        });
      }
    } catch {
      // Retry until deadline.
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return StepVerificationResultSchema.parse({
    passed: false,
    type: check.type,
    detail: `Expected element ${JSON.stringify(check.target)} to be visible.`,
  });
}

async function verifyValueEquals(
  page: Page,
  check: StepVerification,
  deadline: number,
): Promise<StepVerificationResult> {
  if (!check.target) {
    return StepVerificationResultSchema.parse({
      passed: false,
      type: check.type,
      detail: "value_equals verification requires a target selector.",
    });
  }
  const expected = (check.value ?? "").trim();
  let actualVal = "";

  while (true) {
    try {
      const resolved = await resolveTargetLocator(page, undefined, check.target, 400);
      const values = await resolved.locator.evaluate((node) => {
        const el = node as unknown as DomEvalElement;
        const out: string[] = [];
        if (typeof el.value === "string") out.push(el.value.trim());
        if (
          el.tagName?.toLowerCase() === "select" &&
          el.options &&
          typeof el.selectedIndex === "number" &&
          el.selectedIndex >= 0
        ) {
          const opt = el.options[el.selectedIndex];
          if (opt?.textContent) out.push(opt.textContent.replace(/\s+/g, " ").trim());
        }
        // Support PrimeNG/custom wrappers (<p-dropdown>, <p-autocomplete>, <p-calendar>)
        const ddLabel = el.querySelector?.(".ui-dropdown-label, .p-dropdown-label");
        if (ddLabel?.textContent) {
          out.push(ddLabel.textContent.replace(/\s+/g, " ").trim());
        }
        const innerInput = el.querySelector?.('input:not([type="hidden"])');
        if (innerInput && typeof innerInput.value === "string" && innerInput.value.trim()) {
          out.push(innerInput.value.trim());
        }
        return out;
      });

      actualVal = values[0] ?? "";
      if (values.some((v) => v === expected || v.toLowerCase() === expected.toLowerCase())) {
        return StepVerificationResultSchema.parse({
          passed: true,
          type: check.type,
          detail: `Element value matches "${expected}".`,
          actual: actualVal,
        });
      }
    } catch {
      // Retry until deadline.
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return StepVerificationResultSchema.parse({
    passed: false,
    type: check.type,
    detail: `Expected element value "${expected}", got "${actualVal}".`,
    actual: actualVal,
  });
}

async function verifyDomChanged(
  page: Page,
  check: StepVerification,
  options: VerifyStepOptions,
  timeoutMs: number,
  deadline: number,
): Promise<StepVerificationResult> {
  const baselineHash = options.previousDomHash ?? check.value;
  const baselineUrl = options.previousUrl;
  let lastHash = "";

  while (true) {
    try {
      const snap = await computeQuickDomFingerprint(page);
      lastHash = snap.hash;
      const urlChanged = Boolean(baselineUrl && snap.url !== baselineUrl);
      const hashChanged = Boolean(baselineHash && snap.hash && snap.hash !== baselineHash);
      if (urlChanged || hashChanged) {
        return StepVerificationResultSchema.parse({
          passed: true,
          type: check.type,
          detail: urlChanged
            ? `DOM changed (URL moved to ${snap.url}).`
            : `DOM changed (hash ${baselineHash} -> ${snap.hash}).`,
          actual: snap.hash,
        });
      }
      if (!baselineHash && !baselineUrl) {
        return StepVerificationResultSchema.parse({
          passed: false,
          type: check.type,
          detail: "dom_changed verification has no baseline hash or URL to compare against.",
          actual: snap.hash,
        });
      }
    } catch {
      // Retry until deadline.
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  return StepVerificationResultSchema.parse({
    passed: false,
    type: check.type,
    detail: `DOM did not change within ${timeoutMs}ms (hash remained "${lastHash}").`,
    actual: lastHash,
  });
}

/**
 * Verifies post-step browser state (`url_contains`, `text_visible`, `element_visible`,
 * `value_equals`, `dom_changed`) with bounded polling for SPA/navigation settlement.
 */
export async function verifyStep(
  page: Page,
  check: StepVerification,
  options: VerifyStepOptions = {},
): Promise<StepVerificationResult> {
  const timeoutMs = check.timeoutMs ?? options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  switch (check.type) {
    case "url_contains":
      return verifyUrlContains(page, check, deadline);
    case "text_visible":
      return verifyTextVisible(page, check, deadline);
    case "element_visible":
      return verifyElementVisible(page, check, deadline);
    case "value_equals":
      return verifyValueEquals(page, check, deadline);
    default:
      return verifyDomChanged(page, check, options, timeoutMs, deadline);
  }
}
