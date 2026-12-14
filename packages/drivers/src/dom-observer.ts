import { createHash } from "node:crypto";
import {
  BrowserObservationSchema,
  type BrowserObservation,
  type DomElement,
  type DomRef,
  type ObserveOptions,
  type SiteObserveHints,
} from "@anvikta-labs/karta-shared";
import type { Page } from "playwright-core";
import type { DomEvalElement, DomEvalGlobal } from "./dom-eval-types.js";
import { detectHandover } from "./handover-detector.js";

export const DEFAULT_MAX_ELEMENTS = 60;
export const DEFAULT_MAX_TEXT_CHARS = 1200;

export type ActiveDomSecrets =
  | Map<string, string>
  | ReadonlyMap<string, string>
  | Readonly<Record<string, string>>
  | readonly string[];

export interface ObservePageOptions extends Omit<ObserveOptions, "activeSecrets"> {
  activeSecrets?: ActiveDomSecrets;
  /** Optional key-tagged active vault secrets (always redacted to `[vault:<key>]`). */
  activeVaultSecrets?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** Suppresses `login` handover detection when credentials are active. */
  ignoreLoginWall?: boolean;
  /** Whether to inject/refresh `data-karta-ref` attributes on the live DOM (default: true). */
  assignRefs?: boolean;
  /** Optional redacted screenshot capturer (ensures includeScreenshot never returns unredacted secret bboxes). */
  captureScreenshot?: () => Promise<Buffer>;
}

export interface NormalizedSecret {
  label: string;
  value: string;
}

const VAULT_TEMPLATE_RE = /\{\{\s*vault:([a-zA-Z0-9_.-]+)\s*\}\}/g;

const CONSEQUENTIAL_SUBMIT_RE =
  /\b(submit|send|book|pay|payment|checkout|delete|remove|confirm|purchase|buy\s+now|place\s+order|transfer|install|publish|register|sign\s*up|proceed\s+to\s+pay|complete\s+payment|confirm\s+booking|deactivate|cancel\s+account|apply\s+leave|delete\s+account)\b/i;

const READONLY_CONTROL_RE =
  /^(search(\s+\w+)?|modify\s+search|find(\s+\w+)?|filter(\s+\w+)?|sort(\s+\w+)?|lookup|check(\s+\w+)?|compare(\s+\w+)?|show(\s+\w+)?|view(\s+\w+)?|next|back|previous|reset|clear|go|refresh|reload|close(\s+(modal|dialog|popup|alert|banner))?|dismiss|ok|got\s+it|×|✕|✖|x|english|hindi|हिंदी|मराठी|தமிழ்|తెలుగు|বাংলা|ગુજરાતી|ಕನ್ನಡ|മലയാളം|ਪੰਜਾਬੀ|اردو)$/i;

/**
 * Normalizes active secrets (Map of key->value, Record of key->value, or array of raw secret strings)
 * sorted longest-first to avoid partial substring leakage.
 */
export function normalizeActiveSecrets(
  activeSecrets?: ActiveDomSecrets,
): NormalizedSecret[] {
  if (!activeSecrets) return [];

  const entries: NormalizedSecret[] = [];
  if (Array.isArray(activeSecrets)) {
    for (const raw of activeSecrets) {
      const value = String(raw);
      if (value.trim().length >= 3) {
        entries.push({ label: "[vault:redacted]", value });
      }
    }
  } else if (activeSecrets instanceof Map) {
    for (const [key, raw] of activeSecrets.entries()) {
      const value = String(raw);
      if (value.trim().length >= 3) {
        const safeKey = String(key).replace(/[^a-zA-Z0-9_.-]/g, "") || "redacted";
        entries.push({ label: `[vault:${safeKey}]`, value });
      }
    }
  } else {
    for (const [key, raw] of Object.entries(activeSecrets)) {
      const value = String(raw);
      if (value.trim().length >= 3) {
        const safeKey = key.replace(/[^a-zA-Z0-9_.-]/g, "") || "redacted";
        entries.push({ label: `[vault:${safeKey}]`, value });
      }
    }
  }

  return entries.sort((a, b) => b.value.length - a.value.length);
}

function buildSecretRedactionVariants(value: string): string[] {
  const variants = new Set<string>([value]);
  const trimmed = value.trim();
  if (trimmed.length >= 3) variants.add(trimmed);

  // Whitespace and hyphen normalized forms
  const collapsedSpaces = trimmed.replace(/\s+/g, " ");
  if (collapsedSpaces.length >= 3) variants.add(collapsedSpaces);
  const hyphenToSpace = trimmed.replace(/[\s-]+/g, " ");
  if (hyphenToSpace.length >= 3) variants.add(hyphenToSpace);
  const spaceToHyphen = trimmed.replace(/[\s-]+/g, "-");
  if (spaceToHyphen.length >= 3) variants.add(spaceToHyphen);
  const stripped = trimmed.replace(/[\s-]+/g, "");
  if (stripped.length >= 6 && stripped !== value) {
    variants.add(stripped);
  }

  // URL-encoded (standard + strict RFC-3986) and form-encoded variants
  try {
    const encoded = encodeURIComponent(value);
    if (encoded !== value && encoded.length >= 3) {
      variants.add(encoded);
      const lowerEncoded = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (lowerEncoded !== encoded) variants.add(lowerEncoded);
    }

    const strictEncoded = encoded.replace(
      /[!'()*]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    if (strictEncoded !== value && strictEncoded.length >= 3) {
      variants.add(strictEncoded);
      const lowerStrict = strictEncoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (lowerStrict !== strictEncoded) variants.add(lowerStrict);
    }

    const formEncoded = new URLSearchParams([["v", value]]).toString().slice(2);
    if (formEncoded !== value && formEncoded.length >= 3) {
      variants.add(formEncoded);
      const lowerForm = formEncoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (lowerForm !== formEncoded) variants.add(lowerForm);
    }

    const plusEncoded = encoded.replace(/%20/g, "+");
    if (plusEncoded !== value && plusEncoded.length >= 3) {
      variants.add(plusEncoded);
    }
  } catch {
    // Ignore encoding errors for invalid surrogate sequences.
  }

  // JSON-escaped form
  const jsonEscaped = JSON.stringify(value).slice(1, -1);
  if (jsonEscaped !== value && jsonEscaped.length >= 3) {
    variants.add(jsonEscaped);
  }

  return Array.from(variants).sort((a, b) => b.length - a.length);
}

/**
 * Redacts literal `{{vault:...}}` markers and active secret values (exact, whitespace/hyphen-normalized,
 * URL-encoded, form-encoded, and JSON-escaped forms) from any text before it reaches a prompt or log.
 */
export function redactTextWithSecrets(
  input: string,
  activeSecrets?: ActiveDomSecrets,
  activeVaultSecrets?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): { text: string; count: number } {
  if (!input) return { text: input, count: 0 };

  // Sentinel placeholders prevent shorter secrets from corrupting already-emitted `[vault:<key>]` tags.
  let sentinelStart = "\uE000KARTA_V_";
  while (input.includes(sentinelStart)) {
    sentinelStart += "_";
  }
  const sentinelEnd = "\uE001";
  const replacementLabels: string[] = [];
  const allocateSentinel = (label: string): string => {
    const idx = replacementLabels.length;
    replacementLabels.push(label);
    return `${sentinelStart}${idx}${sentinelEnd}`;
  };

  let text = input;
  let count = 0;

  text = text.replace(VAULT_TEMPLATE_RE, (_match, key: string) => {
    count += 1;
    return allocateSentinel(`[vault:${key}]`);
  });

  // Key-tagged vault secrets take precedence over anonymous secrets if both contain the same value.
  const combinedSecrets: NormalizedSecret[] = [
    ...normalizeActiveSecrets(activeVaultSecrets),
    ...normalizeActiveSecrets(activeSecrets),
  ];

  const variantMap = new Map<string, { variant: string; label: string; origLen: number; isKeyed: boolean }>();
  for (const { label, value } of combinedSecrets) {
    const isKeyed = label !== "[vault:redacted]";
    for (const variant of buildSecretRedactionVariants(value)) {
      if (!variant) continue;
      const existing = variantMap.get(variant);
      if (
        !existing ||
        (isKeyed && !existing.isKeyed) ||
        (isKeyed === existing.isKeyed && value.length > existing.origLen)
      ) {
        variantMap.set(variant, { variant, label, origLen: value.length, isKeyed });
      }
    }
  }

  const orderedVariants = Array.from(variantMap.values()).sort(
    (a, b) => b.variant.length - a.variant.length || b.origLen - a.origLen,
  );

  for (const { variant, label } of orderedVariants) {
    if (!text.includes(variant)) continue;
    const parts = text.split(variant);
    count += parts.length - 1;
    text = parts.join(allocateSentinel(label));
  }

  if (replacementLabels.length > 0) {
    for (let i = 0; i < replacementLabels.length; i += 1) {
      const token = `${sentinelStart}${i}${sentinelEnd}`;
      if (text.includes(token)) {
        text = text.split(token).join(replacementLabels[i]!);
      }
    }
  }

  return { text, count };
}

function matchesAnyPattern(value: string, patterns?: readonly string[]): boolean {
  if (!value || !patterns?.length) return false;
  for (const raw of patterns) {
    try {
      if (new RegExp(raw, "i").test(value)) return true;
    } catch {
      // Ignore malformed pattern strings.
    }
  }
  return false;
}

/**
 * Classifies whether a DOM element represents a consequential/submit-like action
 * (vital for PolicyEngine T2/T3 enforcement).
 */
export function classifyIsSubmitLike(
  meta: {
    tag: string;
    type?: string;
    role?: string;
    text?: string;
    name?: string;
    ariaLabel?: string;
    id?: string;
  },
  observeHints?: SiteObserveHints,
): boolean {
  const tag = meta.tag.toLowerCase();
  const type = (meta.type ?? "").toLowerCase();
  const role = (meta.role ?? "").toLowerCase();
  const label = (meta.text || meta.ariaLabel || meta.name || "").trim();
  const combined = [meta.text, meta.ariaLabel, meta.name, meta.id]
    .filter((v): v is string => Boolean(v && v.trim()))
    .join(" ");

  const isClickable =
    tag === "button" ||
    tag === "a" ||
    role === "button" ||
    role === "link" ||
    role === "menuitem" ||
    (tag === "input" && (type === "submit" || type === "button" || type === "image"));

  if (!isClickable) return false;

  // Hard universal + site consequential guards ALWAYS win (cannot be downgraded).
  if (CONSEQUENTIAL_SUBMIT_RE.test(combined)) {
    return true;
  }
  if (matchesAnyPattern(combined, observeHints?.consequentialControlPatterns)) {
    return true;
  }

  if (type === "submit") {
    // Allow explicitly benign read-only search/filter controls if they carry no consequential keywords.
    if (label) {
      if (READONLY_CONTROL_RE.test(label)) {
        return false;
      }
      const lowerLabel = label.toLowerCase();
      if (observeHints?.readonlyButtonLabels?.some((b) => b.trim().toLowerCase() === lowerLabel)) {
        return false;
      }
      if (matchesAnyPattern(label, observeHints?.readonlyControlPatterns)) {
        return false;
      }
    }
    return true;
  }

  return false;
}

/**
 * Computes a deterministic short fingerprint of an observation for `dom_changed` checks and loop detection.
 */
export function computeDomHash(
  url: string,
  title: string,
  elements: readonly DomElement[],
  visibleTextExcerpt: string,
): string {
  const payload = JSON.stringify({
    url,
    title,
    elements: elements.map((el) => [
      el.ref,
      el.tag,
      el.type ?? "",
      el.name ?? "",
      el.text,
      el.value ?? "",
      el.checked ?? "",
      el.disabled,
    ]),
    text: visibleTextExcerpt,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

interface RawDomElement {
  ref: string;
  tag: string;
  role?: string;
  name?: string;
  text: string;
  type?: string;
  value?: string;
  placeholder?: string;
  href?: string;
  ariaLabel?: string;
  id?: string;
  options?: string[];
  disabled: boolean;
  checked?: boolean;
  bbox?: { x: number; y: number; width: number; height: number };
  isPassword: boolean;
}

interface RawPageExtract {
  url: string;
  title: string;
  focusedRef?: string;
  elements: RawDomElement[];
  visibleText: string;
  truncatedElements: boolean;
  truncatedText: boolean;
}

/**
 * Lite-tier DOM pruner designed for LFM3-1.7B (--ctx-size 8192).
 * Assigns deterministic `@e1..@eN` refs via temporary `data-karta-ref` attributes,
 * marks `isPassword` / `isSubmitLike`, redacts secrets, and runs handover detection.
 */
export async function observePage(
  page: Page,
  opts: ObservePageOptions = {},
): Promise<BrowserObservation> {
  const observeHints = opts.siteHints?.observer;
  const maxElements = opts.maxElements ?? observeHints?.maxElements ?? DEFAULT_MAX_ELEMENTS;
  const maxTextChars = opts.maxTextChars ?? observeHints?.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  const assignRefs = opts.assignRefs ?? true;

  const evalLimits = {
    maxElements,
    maxTextChars,
    assignRefs,
    extraInteractiveSelectors: observeHints?.extraInteractiveSelectors ?? [],
    prioritySelectors: observeHints?.prioritySelectors ?? [],
    deprioritizeSelectors: observeHints?.deprioritizeSelectors ?? [],
    mainTextSelectors: observeHints?.mainTextSelectors ?? [],
    ignoreAriaLabelPatterns: observeHints?.ignoreAriaLabelPatterns ?? [],
  };

  const raw: RawPageExtract = await page.evaluate(
    (limits: {
      maxElements: number;
      maxTextChars: number;
      assignRefs: boolean;
      extraInteractiveSelectors: string[];
      prioritySelectors: string[];
      deprioritizeSelectors: string[];
      mainTextSelectors: string[];
      ignoreAriaLabelPatterns: string[];
    }) => {
      const g = globalThis as unknown as DomEvalGlobal;
      const doc = g.document;
      const win = g.window;

      // Clear stale refs from previous observations so @eN resolution is always deterministic.
      if (limits.assignRefs) {
        for (const oldEl of Array.from(doc.querySelectorAll("[data-karta-ref]"))) {
          oldEl.removeAttribute("data-karta-ref");
        }
      }

      const collapse = (s: string | null | undefined, maxLen: number): string => {
        if (!s) return "";
        const clean = s.replace(/\s+/g, " ").trim();
        return clean.length > maxLen ? `${clean.slice(0, Math.max(0, maxLen - 1))}…` : clean;
      };

      const ignoredAriaRegexes: RegExp[] = [
        /SafeValue\s+must\s+use\s+\[property\]=binding/i,
      ];
      for (const pat of limits.ignoreAriaLabelPatterns) {
        try {
          ignoredAriaRegexes.push(new RegExp(pat, "i"));
        } catch {
          // Ignore malformed regex pattern.
        }
      }

      const getCleanAriaLabel = (el: DomEvalElement): string => {
        const rawAria = el.getAttribute("aria-label") ?? el.getAttribute("arialabel");
        if (!rawAria || !rawAria.trim()) return "";
        const trimmed = rawAria.trim();
        for (const re of ignoredAriaRegexes) {
          if (re.test(trimmed)) return "";
        }
        return collapse(trimmed, 120);
      };

      const safeMatches = (el: DomEvalElement, sel: string): boolean => {
        try {
          return Boolean(el.matches?.(sel));
        } catch {
          return false;
        }
      };

      const safeMatchesOrInside = (el: DomEvalElement, selectors: readonly string[]): boolean => {
        for (const sel of selectors) {
          try {
            if (el.matches?.(sel) || el.closest(sel)) return true;
          } catch {
            // Ignore invalid custom CSS selector.
          }
        }
        return false;
      };

      const isVisible = (el: DomEvalElement): boolean => {
        if (el.hidden) return false;
        if (el.getAttribute("aria-hidden") === "true") return false;
        if (el.closest(".ui-helper-hidden-accessible, .p-hidden-accessible")) return false;
        const style = win.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return false;
        if (parseFloat(style.opacity || "1") === 0) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;

        // Guard against elements visually clipped to 0px or hidden inside opacity-0/aria-hidden ancestors.
        let anc = el.parentElement ?? null;
        let depth = 0;
        while (anc && anc !== doc.body && depth < 12) {
          if (anc.hidden || anc.getAttribute("aria-hidden") === "true") return false;
          const ancStyle = win.getComputedStyle(anc);
          if (ancStyle.display === "none" || ancStyle.visibility === "hidden") return false;
          if (parseFloat(ancStyle.opacity || "1") === 0) return false;
          const ov = ancStyle.overflow ?? "";
          const ovX = ancStyle.overflowX ?? "";
          const ovY = ancStyle.overflowY ?? "";
          if (ov === "hidden" || ovX === "hidden" || ovY === "hidden") {
            const ancRect = anc.getBoundingClientRect();
            if (ancRect.width <= 0 || ancRect.height <= 0) return false;
          }
          anc = anc.parentElement ?? null;
          depth += 1;
        }
        return true;
      };

      const isTextContainerVisible = (el: DomEvalElement): boolean => {
        if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
        const style = win.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return false;
        if (parseFloat(style.opacity || "1") === 0) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return true;
        return Boolean((el.innerText ?? "").trim());
      };

      const getExplicitForLabel = (el: DomEvalElement): string => {
        if (!el.id) return "";
        const escapedId = el.id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        try {
          const labelEl = doc.querySelector(`label[for="${escapedId}"]`);
          if (labelEl?.textContent) {
            return collapse(labelEl.textContent, 120);
          }
        } catch {
          // Ignore unusual IDs.
        }
        return "";
      };

      const inferIconFallbackLabel = (el: DomEvalElement): string => {
        if (
          safeMatches(el, ".ui-dialog-titlebar-close, .p-dialog-header-close, .loginCloseBtn") ||
          Boolean(el.querySelector?.(".pi-times, .fa-times, .fa-close, .fa-window-close"))
        ) {
          return "Close";
        }
        if (safeMatches(el, ".ui-datepicker-prev, .p-datepicker-prev")) {
          return "Previous Month";
        }
        if (safeMatches(el, ".ui-datepicker-next, .p-datepicker-next")) {
          return "Next Month";
        }
        if (safeMatches(el, ".modifyExchange") || Boolean(el.querySelector?.(".fa-exchange"))) {
          return "Swap stations";
        }
        return "";
      };

      const getLabelText = (el: DomEvalElement): string => {
        const ariaLabel = getCleanAriaLabel(el);
        if (ariaLabel) return ariaLabel;

        const labelledBy = el.getAttribute("aria-labelledby");
        if (labelledBy) {
          const parts: string[] = [];
          for (const id of labelledBy.split(/\s+/)) {
            const target = id ? doc.getElementById(id) : null;
            if (target?.textContent) parts.push(target.textContent);
          }
          const joined = collapse(parts.join(" "), 120);
          if (joined) return joined;
        }

        const forLabel = getExplicitForLabel(el);
        if (forLabel) return forLabel;

        const wrappingLabel = el.closest("label");
        if (wrappingLabel?.textContent) {
          const t = collapse(wrappingLabel.textContent, 120);
          if (t) return t;
        }

        const titleAttr = el.getAttribute("title");
        if (titleAttr && titleAttr.trim()) return collapse(titleAttr, 120);

        const placeholder = el.getAttribute("placeholder");
        if (placeholder && placeholder.trim()) return collapse(placeholder, 120);

        const iconLabel = inferIconFallbackLabel(el);
        if (iconLabel) return iconLabel;

        // Angular / PrimeNG host wrapper fallback ONLY for primary widget input/combobox
        // (never for inner calendar arrows, day cells, or dropdown option overlays).
        const isPrimaryWidgetControl =
          el.tagName.toLowerCase() === "input" || safeMatches(el, ".ui-dropdown, .p-dropdown");
        if (isPrimaryWidgetControl) {
          const widgetHost = el.closest("p-autocomplete, p-calendar, p-dropdown, p-checkbox");
          if (widgetHost && widgetHost !== el) {
            const hostAria = getCleanAriaLabel(widgetHost);
            if (hostAria) return hostAria;
            const hostPh = widgetHost.getAttribute("placeholder");
            if (hostPh && hostPh.trim()) return collapse(hostPh, 120);
            if (widgetHost.id) {
              const hostForLabel = getExplicitForLabel(widgetHost);
              if (hostForLabel) return hostForLabel;
              return collapse(widgetHost.id, 120);
            }
          }
        }

        return "";
      };

      const inferRole = (
        el: DomEvalElement,
        tag: string,
        type: string,
        fromExtraSelector: boolean,
      ): string | undefined => {
        const explicit = el.getAttribute("role");
        if (explicit && explicit.trim()) return explicit.trim().toLowerCase();
        if (safeMatches(el, ".ui-dropdown, .p-dropdown")) return "combobox";
        if (
          safeMatches(
            el,
            ".ui-dropdown-item, .p-dropdown-item, .ui-autocomplete-list-item, .p-autocomplete-item",
          )
        ) {
          return "option";
        }
        if (
          safeMatches(
            el,
            ".ui-dialog-titlebar-close, .p-dialog-header-close, .loginCloseBtn, .modifyExchange, .ui-datepicker-prev, .ui-datepicker-next, .p-datepicker-prev, .p-datepicker-next",
          ) ||
          Boolean(el.closest(".ui-datepicker td, .p-datepicker td"))
        ) {
          return "button";
        }
        if (tag === "a") return el.getAttribute("href") ? "link" : "button";
        if (tag === "button") return "button";
        if (tag === "select") return "combobox";
        if (tag === "textarea") return "textbox";
        if (tag === "input") {
          if (type === "button" || type === "submit" || type === "reset" || type === "image") {
            return "button";
          }
          if (type === "checkbox") return "checkbox";
          if (type === "radio") return "radio";
          if (type === "search") return "searchbox";
          if (type === "number") return "spinbutton";
          return "textbox";
        }
        if (fromExtraSelector) return "button";
        return undefined;
      };

      const baseSelector = [
        "a[href]",
        "button",
        "input",
        "select",
        "textarea",
        '[role="button"]',
        '[role="link"]',
        '[role="textbox"]',
        '[role="combobox"]',
        '[role="checkbox"]',
        '[role="radio"]',
        '[role="tab"]',
        '[role="searchbox"]',
        '[role="switch"]',
        '[role="option"]',
        '[role="menuitem"]',
        ".ui-dropdown",
        ".p-dropdown",
        ".ui-dropdown-item",
        ".p-dropdown-item",
        ".ui-autocomplete-list-item",
        ".p-autocomplete-item",
        ".ui-datepicker td:not(.ui-datepicker-unselectable) a:not(.ui-state-disabled)",
        ".p-datepicker td:not(.p-datepicker-other-month) span:not(.p-disabled)",
        ".ui-datepicker-prev",
        ".ui-datepicker-next",
        ".p-datepicker-prev",
        ".p-datepicker-next",
        ".ui-dialog-titlebar-close",
        ".p-dialog-header-close",
      ].join(", ");

      const candidateSet = new Set<DomEvalElement>();
      const extraMatchedSet = new Set<DomEvalElement>();
      for (const el of Array.from(doc.querySelectorAll(baseSelector))) {
        candidateSet.add(el);
      }
      for (const extraSel of limits.extraInteractiveSelectors) {
        try {
          for (const el of Array.from(doc.querySelectorAll(extraSel))) {
            if (!candidateSet.has(el)) {
              extraMatchedSet.add(el);
            }
            candidateSet.add(el);
          }
        } catch {
          // Ignore invalid site-specific CSS selector.
        }
      }

      const activeEl = doc.activeElement;
      const modalOverlaySelector =
        '[role="dialog"], [role="alertdialog"], [aria-modal="true"], .ui-dialog, .p-dialog, .ui-confirmdialog, .p-confirmdialog, .modal.show, .modal-dialog';
      const popupOverlaySelector =
        '[role="listbox"], .ui-overlaypanel, .p-overlaypanel, .ui-autocomplete-panel, .p-autocomplete-panel, .ui-dropdown-panel, .p-dropdown-panel, .ui-datepicker, .p-datepicker';
      const chromeSelector =
        'header, nav, footer, app-header, app-footer, [role="navigation"], [role="banner"], [role="contentinfo"]';

      interface RankedCandidate {
        el: DomEvalElement;
        tag: string;
        type: string;
        role?: string;
        priority: number;
        domIndex: number;
      }

      const visibleCandidates: RankedCandidate[] = [];
      let domIndex = 0;

      for (const el of candidateSet) {
        const tag = el.tagName.toLowerCase();
        const rawTypeAttr = el.getAttribute("type")?.trim().toLowerCase() ?? "";
        let type: string;
        if (rawTypeAttr) {
          type = rawTypeAttr;
        } else if (tag === "button") {
          // HTML5 defaults <button>.type to "submit" even outside a <form>.
          // Only treat an untyped <button> as "submit" when it is actually form-associated.
          type = el.closest("form") || el.getAttribute("form") ? "submit" : "button";
        } else {
          type = (el.type ?? "").toLowerCase();
        }
        if (tag === "input" && type === "hidden") continue;
        // Skip redundant unlabeled PrimeNG dropdown trigger arrow when its parent `.ui-dropdown`/`.p-dropdown` is visible.
        if (safeMatches(el, ".ui-dropdown-trigger, .p-dropdown-trigger")) {
          const parentDrop = el.closest(".ui-dropdown, .p-dropdown");
          if (parentDrop && isVisible(parentDrop)) continue;
        }
        if (!isVisible(el)) continue;

        const role = inferRole(el, tag, type, extraMatchedSet.has(el));
        let priority: number;

        const inModal = Boolean(el.closest(modalOverlaySelector));
        const inPopupOverlay = Boolean(el.closest(popupOverlaySelector)) || role === "option";

        if (inModal) {
          priority = 0;
        } else if (inPopupOverlay) {
          priority = 1;
        } else if (
          el === activeEl ||
          (limits.prioritySelectors.length > 0 &&
            safeMatchesOrInside(el, limits.prioritySelectors) &&
            !safeMatchesOrInside(el, limits.deprioritizeSelectors))
        ) {
          priority = 2;
        } else if (
          (limits.deprioritizeSelectors.length > 0 &&
            safeMatchesOrInside(el, limits.deprioritizeSelectors)) ||
          Boolean(el.closest(chromeSelector))
        ) {
          priority = 5;
        } else if (tag === "a" || role === "link") {
          priority = 4;
        } else {
          priority = 3;
        }

        visibleCandidates.push({
          el,
          tag,
          type,
          role,
          priority,
          domIndex,
        });
        domIndex += 1;
      }

      // Priority-tiered stable ordering: active modals/overlays and core form/content controls
      // always stay ahead of navbar/footer chrome so complex portals never lose critical actions.
      visibleCandidates.sort((a, b) => a.priority - b.priority || a.domIndex - b.domIndex);
      const truncatedElements = visibleCandidates.length > limits.maxElements;
      const selectedCandidates = visibleCandidates.slice(0, limits.maxElements);

      const elements: RawDomElement[] = [];
      let counter = 0;

      for (const item of selectedCandidates) {
        const { el, tag, type, role } = item;
        counter += 1;
        const ref = `@e${counter}`;
        if (limits.assignRefs) {
          el.setAttribute("data-karta-ref", ref);
        }

        const labelText = getLabelText(el);
        const cleanAria = getCleanAriaLabel(el);
        const placeholder = collapse(el.getAttribute("placeholder"), 120) || undefined;
        const id = el.id?.trim() || undefined;
        const isPassword =
          tag === "input" &&
          (type === "password" ||
            (el.getAttribute("autocomplete") ?? "").toLowerCase().includes("password"));

        let text = "";
        let value: string | undefined;
        let options: string[] | undefined;
        let checked: boolean | undefined;
        let ariaLabel: string | undefined = cleanAria || undefined;

        if (tag === "select") {
          const optList: string[] = [];
          const rawOpts = el.options ? Array.from(el.options) : [];
          for (const opt of rawOpts.slice(0, 20)) {
            const optLabel = collapse(opt.textContent, 60);
            const optVal = (opt.value ?? "").trim();
            if (optVal && optLabel && optVal.toLowerCase() !== optLabel.toLowerCase()) {
              optList.push(`${optVal} (${optLabel})`);
            } else if (optVal || optLabel) {
              optList.push(optVal || optLabel);
            }
          }
          if (optList.length > 0) options = optList;
          const selectedOpt =
            typeof el.selectedIndex === "number" && el.selectedIndex >= 0
              ? rawOpts[el.selectedIndex]
              : undefined;
          value = selectedOpt ? (selectedOpt.value || collapse(selectedOpt.textContent, 80)) : el.value;
          text = selectedOpt ? collapse(selectedOpt.textContent, 80) : "";
        } else if (safeMatches(el, ".ui-dropdown, .p-dropdown")) {
          const lblNode = el.querySelector?.(".ui-dropdown-label, .p-dropdown-label");
          const currentLabel = collapse(lblNode?.textContent ?? el.innerText ?? el.textContent, 80);
          text = currentLabel;
          value = currentLabel || undefined;
          if (!ariaLabel && labelText && labelText !== currentLabel) {
            ariaLabel = labelText;
          }
        } else if (tag === "input") {
          if (type === "checkbox" || type === "radio") {
            checked = Boolean(el.checked);
            // Prefer visible <label for="..."> text so concise labels (e.g. "Flexible With Date")
            // remain visible even when aria-label holds a longer tooltip description.
            text = getExplicitForLabel(el) || labelText;
          } else if (type === "submit" || type === "button" || type === "reset") {
            text = collapse(el.value ?? el.getAttribute("value"), 120) || labelText;
          } else {
            value = el.value ?? "";
            text = "";
          }
        } else if (tag === "textarea") {
          value = el.value ?? "";
          text = "";
        } else {
          text = collapse(el.innerText ?? el.textContent, 120);
          if (!text && !ariaLabel && labelText) {
            ariaLabel = labelText;
          }
        }

        const name = labelText || text || placeholder || el.getAttribute("name") || undefined;
        const rawHref = tag === "a" ? el.getAttribute("href") ?? undefined : undefined;
        const disabled =
          Boolean(el.disabled) ||
          el.getAttribute("disabled") !== null ||
          el.getAttribute("aria-disabled") === "true" ||
          safeMatches(el, ".ui-state-disabled, .p-disabled, .disable-book");

        const rect = el.getBoundingClientRect();
        const bbox = {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.max(0, Math.round(rect.width)),
          height: Math.max(0, Math.round(rect.height)),
        };

        elements.push({
          ref,
          tag,
          role,
          name,
          text,
          type: type || undefined,
          value,
          placeholder,
          href: rawHref ? rawHref.slice(0, 200) : undefined,
          ariaLabel,
          id,
          options,
          disabled,
          checked,
          bbox,
          isPassword,
        });
      }

      let focusedRef: string | undefined;
      const active = doc.activeElement;
      if (active) {
        const directRef = active.getAttribute("data-karta-ref");
        if (directRef) {
          focusedRef = directRef;
        } else {
          const ancestor = active.closest("[data-karta-ref]");
          const ancRef = ancestor?.getAttribute("data-karta-ref");
          if (ancRef) focusedRef = ancRef;
        }
      }

      const normalizeBlock = (rawText: string): string =>
        rawText
          .replace(/[ \t]+/g, " ")
          .replace(/\n{3,}/g, "\n\n")
          .trim();

      const bodyText = normalizeBlock((doc.body?.innerText ?? doc.body?.textContent ?? "") || "");
      const prioritizedSections: string[] = [];
      const seenSections = new Set<string>();
      const pushSection = (rawSection: string): boolean => {
        const norm = normalizeBlock(rawSection);
        if (!norm || seenSections.has(norm)) return false;
        // Skip nested containers whose text is already fully contained in an earlier section.
        if (prioritizedSections.some((existing) => existing.includes(norm))) return false;
        seenSections.add(norm);
        prioritizedSections.push(norm);
        return true;
      };

      // Surface active dialog/modal text first so planners immediately see blocking alerts/prompts.
      for (const modalEl of Array.from(doc.querySelectorAll(modalOverlaySelector))) {
        if (isTextContainerVisible(modalEl)) {
          pushSection(modalEl.innerText ?? modalEl.textContent ?? "");
        }
      }

      // Surface site-configured main content containers (e.g. search results / train cards) ahead of navbar chrome.
      let mainTextMatched = false;
      for (const textSel of limits.mainTextSelectors) {
        try {
          for (const node of Array.from(doc.querySelectorAll(textSel))) {
            if (isTextContainerVisible(node)) {
              const rawNodeText = node.innerText ?? node.textContent ?? "";
              if (normalizeBlock(rawNodeText)) {
                pushSection(rawNodeText);
                // Track non-overlay main content containers so we don't duplicate full bodyText + footer noise.
                if (!node.closest(modalOverlaySelector) && !node.closest(popupOverlaySelector)) {
                  mainTextMatched = true;
                }
              }
            }
          }
        } catch {
          // Ignore invalid selector.
        }
      }

      let fullText: string;
      if (prioritizedSections.length > 0) {
        const prefixText = prioritizedSections.join("\n\n");
        fullText =
          !mainTextMatched && bodyText && !prefixText.includes(bodyText)
            ? `${prefixText}\n\n${bodyText}`
            : prefixText;
      } else {
        fullText = bodyText;
      }

      const hasTextLimit = Number.isFinite(limits.maxTextChars) && limits.maxTextChars > 0;
      const truncatedText = hasTextLimit && fullText.length > limits.maxTextChars;
      const visibleText = truncatedText
        ? fullText.slice(0, limits.maxTextChars).trimEnd()
        : fullText;

      return {
        url: win.location.href,
        title: collapse(doc.title, 200),
        focusedRef,
        elements,
        visibleText,
        truncatedElements,
        truncatedText,
      };
    },
    evalLimits,
  );

  // Redact active secrets, {{vault:...}} markers, and password values across the entire observation.
  let redactedCount = 0;

  const redactField = (val: string | undefined): string | undefined => {
    if (val === undefined) return undefined;
    const res = redactTextWithSecrets(val, opts.activeSecrets, opts.activeVaultSecrets);
    redactedCount += res.count;
    return res.text;
  };

  const urlRes = redactTextWithSecrets(raw.url, opts.activeSecrets, opts.activeVaultSecrets);
  redactedCount += urlRes.count;

  const titleRes = redactTextWithSecrets(raw.title, opts.activeSecrets, opts.activeVaultSecrets);
  redactedCount += titleRes.count;

  const textRes = redactTextWithSecrets(raw.visibleText, opts.activeSecrets, opts.activeVaultSecrets);
  redactedCount += textRes.count;

  const elements: DomElement[] = raw.elements.map((el) => {
    let safeValue: string | undefined;
    if (el.isPassword) {
      if (el.value && el.value.length > 0) {
        const pwRes = redactTextWithSecrets(el.value, opts.activeSecrets, opts.activeVaultSecrets);
        if (pwRes.count > 0 && /^(?:\[vault:[a-zA-Z0-9_.-]+\])+$/.test(pwRes.text.trim())) {
          redactedCount += pwRes.count;
          safeValue = pwRes.text;
        } else {
          // Never leak raw password input contents into observations.
          redactedCount += 1;
          safeValue = "[REDACTED_PASSWORD]";
        }
      } else {
        safeValue = "";
      }
    } else {
      safeValue = redactField(el.value);
    }

    const safeName = redactField(el.name);
    const safeText = redactField(el.text) ?? "";
    const safePlaceholder = redactField(el.placeholder);
    const safeAriaLabel = redactField(el.ariaLabel);
    const safeHref = redactField(el.href);
    const safeId = redactField(el.id);
    const safeOptions = el.options?.map((o) => redactField(o) ?? o);

    const isSubmitLike = classifyIsSubmitLike(
      {
        tag: el.tag,
        type: el.type,
        role: el.role,
        text: safeText,
        name: safeName,
        ariaLabel: safeAriaLabel,
        id: safeId,
      },
      observeHints,
    );

    return {
      ref: el.ref as DomRef,
      tag: el.tag,
      role: el.role,
      name: safeName,
      text: safeText,
      type: el.type,
      value: safeValue,
      placeholder: safePlaceholder,
      href: safeHref,
      ariaLabel: safeAriaLabel,
      id: safeId,
      options: safeOptions,
      disabled: el.disabled,
      checked: el.checked,
      bbox: el.bbox,
      isPassword: el.isPassword,
      isSubmitLike,
    };
  });

  const domHash = computeDomHash(urlRes.text, titleRes.text, elements, textRes.text);

  let screenshotBase64: string | undefined;
  if (opts.includeScreenshot) {
    try {
      if (opts.captureScreenshot) {
        const buf = await opts.captureScreenshot();
        screenshotBase64 = buf.toString("base64");
      } else {
        // Fail closed if the page has secret fields and no redacted screenshot capturer was provided.
        const hasTaggedSecret = await page
          .evaluate(() => {
            const doc = (globalThis as unknown as Partial<DomEvalGlobal>).document;
            return Boolean(doc?.querySelector('[data-karta-secret-field="1"]'));
          })
          .catch(() => true);
        if (!hasTaggedSecret) {
          const buf = await page.screenshot({ type: "png" });
          screenshotBase64 = buf.toString("base64");
        }
      }
    } catch {
      // Fail closed: never return an unredacted screenshot if redaction/capture fails.
      screenshotBase64 = undefined;
    }
  }

  const rawHandoverDetected = await detectHandover(
    page,
    {
      url: urlRes.text,
      title: titleRes.text,
      visibleTextExcerpt: textRes.text,
      elements,
    },
    {
      ignoreLoginWall: opts.ignoreLoginWall,
      siteHandoverHints: opts.siteHints?.handover,
    },
  );

  const handoverDetected = rawHandoverDetected
    ? {
        ...rawHandoverDetected,
        message: redactField(rawHandoverDetected.message) ?? rawHandoverDetected.message,
        matchedSignals: rawHandoverDetected.matchedSignals.map(
          (sig) => redactField(sig) ?? sig,
        ),
      }
    : undefined;

  return BrowserObservationSchema.parse({
    url: urlRes.text,
    title: titleRes.text,
    focusedRef: raw.focusedRef,
    elements,
    visibleTextExcerpt: textRes.text,
    truncated: raw.truncatedElements || raw.truncatedText,
    untrusted: true,
    redactedCount,
    handoverDetected,
    screenshotBase64,
    domHash,
    timestamp: new Date().toISOString(),
  });
}

function escapeFirewallTags(text: string): string {
  return text.replace(/<(\/?)untrusted_page_content>/gi, "&lt;$1untrusted_page_content&gt;");
}

function quoteAttr(value: string): string {
  return JSON.stringify(escapeFirewallTags(value));
}

/**
 * Compact prompt formatter engineered for LFM3-1.7B (--ctx-size 8192).
 * Wraps all untrusted DOM data in explicit `<untrusted_page_content>` delimiters
 * and escapes any closing-tag injection attempts inside page data.
 */
export function formatObservationForPrompt(obs: BrowserObservation): string {
  const lines: string[] = ["<untrusted_page_content>"];
  lines.push(`URL: ${escapeFirewallTags(obs.url)}`);
  if (obs.title) {
    lines.push(`Title: ${escapeFirewallTags(obs.title)}`);
  }
  if (obs.focusedRef) {
    lines.push(`Focused: ${obs.focusedRef}`);
  }
  if (obs.handoverDetected?.detected) {
    lines.push(
      `HANDOVER_REQUIRED (${obs.handoverDetected.reason}): ${escapeFirewallTags(obs.handoverDetected.message)}`,
    );
  }

  lines.push(`Interactive elements (${obs.elements.length}${obs.truncated ? ", truncated" : ""}):`);
  for (const el of obs.elements) {
    const tagDesc = el.type ? `${el.tag}:${el.type}` : el.tag;
    const parts: string[] = [`${el.ref} [${tagDesc}]`];

    const displayLabel = el.ariaLabel || el.name;
    if (displayLabel && displayLabel !== el.text) {
      parts.push(`label=${quoteAttr(displayLabel)}`);
    }
    if (el.text) {
      parts.push(quoteAttr(el.text));
    }
    if (el.placeholder && el.placeholder !== displayLabel) {
      parts.push(`placeholder=${quoteAttr(el.placeholder)}`);
    }
    if (el.value !== undefined && el.value !== "") {
      parts.push(`value=${quoteAttr(el.value)}`);
    }
    if (el.checked !== undefined) {
      parts.push(`checked=${el.checked ? "true" : "false"}`);
    }
    if (el.options && el.options.length > 0) {
      const optPreview = el.options.slice(0, 10).map(escapeFirewallTags);
      parts.push(`options=${JSON.stringify(optPreview)}`);
    }
    if (el.isPassword) parts.push("[password]");
    if (el.isSubmitLike) parts.push("[submit]");
    if (el.disabled) parts.push("[disabled]");
    if (el.href && el.tag === "a") {
      parts.push(`href=${quoteAttr(el.href)}`);
    }

    lines.push(parts.join(" "));
  }

  if (obs.visibleTextExcerpt) {
    lines.push("Page text:");
    lines.push(escapeFirewallTags(obs.visibleTextExcerpt));
  }

  lines.push("</untrusted_page_content>");
  return lines.join("\n");
}
