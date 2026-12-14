import type { Page } from "playwright-core";
import type {
  BrowserObservation,
  DomElement,
  HandoverDetection,
  HandoverReason,
  SiteHandoverHints,
} from "@anvikta-labs/karta-shared";
import type { DomEvalElement, DomEvalGlobal } from "./dom-eval-types.js";

export const HANDOVER_MESSAGES: Readonly<Record<HandoverReason, string>> = Object.freeze({
  captcha: "Is page par CAPTCHA hai — PC par aap khud bharein, phir 'continue' bhejein.",
  otp: "Is page par OTP maanga gaya hai — PC par aap khud OTP enter karein, phir 'continue' bhejein.",
  payment: "Yeh payment page hai — payment aap khud verify aur complete karein, phir 'continue' bhejein.",
  login: "Is page par login zaroori hai — PC par aap khud sign in karein, phir 'continue' bhejein.",
});

export interface HandoverScanElement {
  tag: string;
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  ariaLabel?: string;
  placeholder?: string;
  autocomplete?: string;
  className?: string;
  isPassword?: boolean;
  /** True when the element sits inside header/nav/footer chrome (and outside an active dialog). */
  inChrome?: boolean;
}

export interface HandoverScanSnapshot {
  url: string;
  title: string;
  visibleText: string;
  elements?: readonly HandoverScanElement[];
  captchaSelectorsMatched?: readonly string[];
  captchaIframeUrls?: readonly string[];
  paymentGatewaySignals?: readonly string[];
  hasPasswordInput?: boolean;
  hasLoginFormSignals?: boolean;
  hasRegistrationSignals?: boolean;
  otpInputSignals?: readonly string[];
}

export interface DetectHandoverOptions {
  /** Suppresses `login` handover detection when credentials are already active for the session. */
  ignoreLoginWall?: boolean;
  /** Optional site-specific handover hints supplied by a registered SitePolicy. */
  siteHandoverHints?: SiteHandoverHints;
}

export interface CaptchaOrOtpTargetMeta {
  tag?: string;
  type?: string;
  id?: string;
  name?: string;
  className?: string;
  placeholder?: string;
  ariaLabel?: string;
  labelText?: string;
  text?: string;
  autocomplete?: string;
  ancestorSignals?: readonly string[];
  iframeSrc?: string;
}

export interface CaptchaOrOtpCheckResult {
  blocked: boolean;
  reason?: "captcha" | "otp";
  signal?: string;
}

const CAPTCHA_ELEMENT_RE =
  /\b(captcha|recaptcha|g-recaptcha|hcaptcha|h-captcha|turnstile|cf-turnstile|security[\s_-]*code|type\s+the\s+characters|enter\s+the\s+characters)\b/i;

const CAPTCHA_TEXT_STRONG_RE =
  /\b(verify\s+you\s+are\s+human|i'?m\s+not\s+a\s+robot|complete\s+(the\s+)?captcha|enter\s+(the\s+)?captcha|captcha\s+security\s+code|security\s+captcha|human\s+verification|type\s+the\s+characters\s+shown|enter\s+the\s+characters\s+shown|solve\s+(the\s+)?captcha)\b/i;

const CAPTCHA_URL_RE = /(recaptcha|hcaptcha|turnstile|challenges\.cloudflare\.com|\/captcha\b)/i;

const OTP_ELEMENT_RE =
  /\b(otp|one[\s_-]*time[\s_-]*(password|passcode|code)|verification[\s_-]*code|sms[\s_-]*code|mpin|tpin|\d+[\s_-]*digit[\s_-]*(otp|code))\b/i;

const OTP_TEXT_STRONG_RE =
  /\b(enter\s+(your\s+|the\s+)?(\d+[\s-]?(digit|character)\s+)?(otp|one[\s-]?time\s*(password|passcode|code)|verification\s*code|sms\s*code|mpin)|one[\s-]?time\s*password|\b\d+[\s-]?digit\s*(otp|verification\s*code)|verify\s+otp|resend\s+otp)\b/i;

const PAYMENT_GATEWAY_RE =
  /\b(razorpay|payu|paytm|stripe|ccavenue|billdesk|cashfree|phonepe|instamojo|net[\s_-]*banking|payment[\s_-]*gateway|checkout[\s_-]*payment)\b/i;

const PAYMENT_INPUT_RE =
  /\b(card[\s_-]*number|cardnumber|cvv|cvc|expiry|exp[\s_-]*date|upi[\s_-]*id|\bupi\b|vpa|debit[\s_-]*card|credit[\s_-]*card|net[\s_-]*banking)\b/i;

const PAYMENT_BUTTON_RE =
  /\b(pay\s+now|complete\s+payment|confirm\s+(and\s+)?pay|make\s+payment|authorize\s+payment|proceed\s+to\s+pay)\b/i;

const PAYMENT_TEXT_RE =
  /\b(payment\s+gateway|complete\s+payment|choose\s+payment\s+method|enter\s+payment\s+details|secure\s+checkout|pay\s+via\s+upi|net\s*banking)\b/i;

const PAYMENT_URL_RE = /(\/payment\b|\/checkout\b|\/pay\b|razorpay|payu|ccavenue|billdesk)/i;

const LOGIN_TEXT_RE =
  /\b(sign\s*in|log\s*in|login|enter\s+your\s+password|member\s+login|account\s+login|user\s+login)\b/i;

const REGISTRATION_TEXT_RE =
  /\b(create\s+(an?\s+)?account|register|registration|sign\s*up|new\s+user\s+registration|workshop\s+registration)\b/i;

const INPUT_LIKE_TAGS = new Set(["input", "textarea"]);
const NON_TEXT_INPUT_TYPES = new Set([
  "hidden",
  "checkbox",
  "radio",
  "submit",
  "button",
  "reset",
  "file",
  "image",
]);

function isEditableInput(el: HandoverScanElement): boolean {
  const tag = el.tag.toLowerCase();
  if (!INPUT_LIKE_TAGS.has(tag)) return false;
  if (tag === "textarea") return true;
  const type = (el.type ?? "text").toLowerCase();
  return !NON_TEXT_INPUT_TYPES.has(type);
}

function collectElementText(el: HandoverScanElement): string {
  return [el.id, el.name, el.ariaLabel, el.placeholder, el.text, el.className]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(" ");
}

function dedupeSignals(signals: readonly string[]): string[] {
  return Array.from(new Set(signals.map((s) => s.trim()).filter(Boolean)));
}

function compileSafeRegex(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern, "i");
  } catch {
    return undefined;
  }
}

function matchAnyPattern(value: string, patterns?: readonly string[]): string | undefined {
  if (!value || !patterns?.length) return undefined;
  for (const raw of patterns) {
    const re = compileSafeRegex(raw);
    if (!re) continue;
    const m = value.match(re);
    if (m?.[0]) return m[0];
  }
  return undefined;
}

function extractPathnameLower(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname.toLowerCase();
  } catch {
    return rawUrl.toLowerCase();
  }
}

function isOnConfiguredNonPaymentPath(url: string, hints?: SiteHandoverHints): boolean {
  if (!hints?.nonPaymentPathPrefixes?.length) return false;
  // Explicit universal or site-configured payment URLs ALWAYS override non-payment path prefixes.
  if (PAYMENT_URL_RE.test(url) || matchAnyPattern(url, hints.paymentUrlPatterns)) {
    return false;
  }
  const pathname = extractPathnameLower(url);
  for (const rawPrefix of hints.nonPaymentPathPrefixes) {
    const prefix = rawPrefix.trim().toLowerCase();
    if (!prefix) continue;
    if (prefix.endsWith("/")) {
      if (pathname.startsWith(prefix)) return true;
    } else if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Defense-in-depth check used by action-executor before clicking or typing into a target element.
 * Guarantees Karta NEVER fills, clicks, or bypasses CAPTCHA or OTP controls even if directly asked.
 */
export function isCaptchaOrOtpElementMeta(
  meta: CaptchaOrOtpTargetMeta,
): CaptchaOrOtpCheckResult {
  if (meta.iframeSrc && CAPTCHA_URL_RE.test(meta.iframeSrc)) {
    return {
      blocked: true,
      reason: "captcha",
      signal: `iframe:${meta.iframeSrc}`,
    };
  }

  const combined = [
    meta.id,
    meta.name,
    meta.className,
    meta.placeholder,
    meta.ariaLabel,
    meta.labelText,
    meta.text,
    ...(meta.ancestorSignals ?? []),
  ]
    .filter((v): v is string => Boolean(v && v.trim()))
    .join(" ");

  if (CAPTCHA_ELEMENT_RE.test(combined) || CAPTCHA_TEXT_STRONG_RE.test(combined)) {
    const match =
      combined.match(CAPTCHA_ELEMENT_RE)?.[0] ??
      combined.match(CAPTCHA_TEXT_STRONG_RE)?.[0] ??
      "captcha";
    return {
      blocked: true,
      reason: "captcha",
      signal: `element:${match.toLowerCase()}`,
    };
  }

  if (meta.autocomplete?.trim().toLowerCase() === "one-time-code") {
    return {
      blocked: true,
      reason: "otp",
      signal: "autocomplete:one-time-code",
    };
  }

  if (OTP_ELEMENT_RE.test(combined) || /\bverify\s+otp\b/i.test(combined)) {
    const match = combined.match(OTP_ELEMENT_RE)?.[0] ?? "otp";
    return {
      blocked: true,
      reason: "otp",
      signal: `element:${match.toLowerCase()}`,
    };
  }

  return { blocked: false };
}

/**
 * Pure deterministic handover detector operating on a structured page snapshot.
 * Priority order: CAPTCHA > OTP > Payment > Login wall.
 */
export function detectHandoverFromSnapshot(
  snapshot: HandoverScanSnapshot,
  options: DetectHandoverOptions = {},
): HandoverDetection | undefined {
  const elements = snapshot.elements ?? [];
  const titleAndText = `${snapshot.title}\n${snapshot.visibleText}`;
  const hasEditableInput = elements.some(isEditableInput);

  // CAPTCHA (highest priority — §5.1 hard invariant)
  const captchaSignals: string[] = [];
  for (const sel of snapshot.captchaSelectorsMatched ?? []) {
    captchaSignals.push(`selector:${sel}`);
  }
  for (const iframeUrl of snapshot.captchaIframeUrls ?? []) {
    if (CAPTCHA_URL_RE.test(iframeUrl)) {
      captchaSignals.push(`iframe:${iframeUrl}`);
    }
  }
  for (const el of elements) {
    const blob = collectElementText(el);
    if (CAPTCHA_ELEMENT_RE.test(blob)) {
      const m = blob.match(CAPTCHA_ELEMENT_RE)?.[0] ?? "captcha";
      captchaSignals.push(`element:${el.tag}:${m.toLowerCase()}`);
    }
  }
  if (CAPTCHA_TEXT_STRONG_RE.test(titleAndText)) {
    const m = titleAndText.match(CAPTCHA_TEXT_STRONG_RE)?.[0] ?? "captcha";
    captchaSignals.push(`text:${m.toLowerCase()}`);
  } else if (CAPTCHA_URL_RE.test(snapshot.url)) {
    captchaSignals.push(`url:${snapshot.url}`);
  } else if (/\bcaptcha\b/i.test(titleAndText) && (hasEditableInput || elements.length === 0)) {
    captchaSignals.push("text:captcha");
  }

  if (captchaSignals.length > 0) {
    return {
      detected: true,
      reason: "captcha",
      message: HANDOVER_MESSAGES.captcha,
      matchedSignals: dedupeSignals(captchaSignals),
    };
  }

  // OTP / Verification Code
  const otpSignals: string[] = [];
  for (const sig of snapshot.otpInputSignals ?? []) {
    otpSignals.push(sig);
  }
  for (const el of elements) {
    if (el.autocomplete?.trim().toLowerCase() === "one-time-code") {
      otpSignals.push("autocomplete:one-time-code");
    }
    const blob = collectElementText(el);
    if (OTP_ELEMENT_RE.test(blob)) {
      const m = blob.match(OTP_ELEMENT_RE)?.[0] ?? "otp";
      otpSignals.push(`element:${el.tag}:${m.toLowerCase()}`);
    }
  }
  if (OTP_TEXT_STRONG_RE.test(titleAndText) && (hasEditableInput || elements.length === 0)) {
    const m = titleAndText.match(OTP_TEXT_STRONG_RE)?.[0] ?? "otp";
    otpSignals.push(`text:${m.toLowerCase()}`);
  }

  if (otpSignals.length > 0) {
    return {
      detected: true,
      reason: "otp",
      message: HANDOVER_MESSAGES.otp,
      matchedSignals: dedupeSignals(otpSignals),
    };
  }

  // Payment / Checkout Gateway
  const siteHints = options.siteHandoverHints;
  const sitePaymentUrlMatch = matchAnyPattern(snapshot.url, siteHints?.paymentUrlPatterns);
  const isPaymentUrl = PAYMENT_URL_RE.test(snapshot.url) || Boolean(sitePaymentUrlMatch);
  const onNonPaymentPath = !isPaymentUrl && isOnConfiguredNonPaymentPath(snapshot.url, siteHints);
  const ignoreScriptGateway =
    onNonPaymentPath && Boolean(siteHints?.ignorePaymentScriptSignalsOnNonPaymentPaths);
  const ignorePassiveText =
    onNonPaymentPath && Boolean(siteHints?.ignorePassivePaymentTextOnNonPaymentPaths);

  const paymentSignals: string[] = [];
  const activeGatewaySignals: string[] = [];
  for (const gw of snapshot.paymentGatewaySignals ?? []) {
    if (ignoreScriptGateway && gw.toLowerCase().startsWith("script:")) {
      continue;
    }
    activeGatewaySignals.push(gw);
    paymentSignals.push(`gateway:${gw}`);
  }
  let paymentInputCount = 0;
  let hasPaymentButton = false;
  for (const el of elements) {
    const blob = collectElementText(el);
    // Real payment inputs (card/CVV/UPI) ALWAYS trigger handover, even on non-payment paths.
    if (isEditableInput(el) && PAYMENT_INPUT_RE.test(blob)) {
      paymentInputCount += 1;
      const m = blob.match(PAYMENT_INPUT_RE)?.[0] ?? "payment_input";
      paymentSignals.push(`input:${m.toLowerCase()}`);
    }
    const tag = el.tag.toLowerCase();
    if (
      (tag === "button" || tag === "a" || el.type === "submit" || el.type === "button") &&
      PAYMENT_BUTTON_RE.test(blob)
    ) {
      // On configured non-payment paths, allow ignoring explicitly benign nav/footer links
      // (never non-chrome submit buttons or actual checkout controls).
      const labelForIgnore = (el.text || el.ariaLabel || el.name || "").trim();
      const ignoredNavLink =
        onNonPaymentPath &&
        (tag === "a" || Boolean(el.inChrome)) &&
        el.type !== "submit" &&
        Boolean(matchAnyPattern(labelForIgnore, siteHints?.ignoredPaymentElementTextPatterns));
      if (!ignoredNavLink) {
        hasPaymentButton = true;
        const m = blob.match(PAYMENT_BUTTON_RE)?.[0] ?? "pay_now";
        paymentSignals.push(`button:${m.toLowerCase()}`);
      }
    }
  }
  const hasPaymentTitle =
    !ignorePassiveText &&
    (PAYMENT_GATEWAY_RE.test(snapshot.title) || PAYMENT_TEXT_RE.test(snapshot.title));

  if (sitePaymentUrlMatch) {
    paymentSignals.push(`url:${sitePaymentUrlMatch.toLowerCase()}`);
  }
  if (!ignorePassiveText && PAYMENT_GATEWAY_RE.test(titleAndText)) {
    const m = titleAndText.match(PAYMENT_GATEWAY_RE)?.[0] ?? "payment_gateway";
    paymentSignals.push(`text:${m.toLowerCase()}`);
  }
  if (
    !ignorePassiveText &&
    PAYMENT_TEXT_RE.test(titleAndText) &&
    (hasEditableInput || hasPaymentButton || isPaymentUrl || hasPaymentTitle || elements.length === 0)
  ) {
    const m = titleAndText.match(PAYMENT_TEXT_RE)?.[0] ?? "payment";
    paymentSignals.push(`heading:${m.toLowerCase()}`);
  }
  if (isPaymentUrl && (paymentInputCount > 0 || hasPaymentButton || paymentSignals.length > 0)) {
    paymentSignals.push("url:payment");
  }

  if (
    Boolean(sitePaymentUrlMatch) ||
    (paymentSignals.length > 0 &&
      (paymentInputCount > 0 ||
        hasPaymentButton ||
        activeGatewaySignals.length > 0 ||
        hasPaymentTitle ||
        isPaymentUrl ||
        (!ignorePassiveText &&
          (PAYMENT_GATEWAY_RE.test(titleAndText) || PAYMENT_TEXT_RE.test(titleAndText)) &&
          elements.length === 0)))
  ) {
    return {
      detected: true,
      reason: "payment",
      message: HANDOVER_MESSAGES.payment,
      matchedSignals: dedupeSignals(paymentSignals),
    };
  }

  // Login wall (when credentials aren't active)
  if (options.ignoreLoginWall) {
    return undefined;
  }

  const hasPasswordInput =
    Boolean(snapshot.hasPasswordInput) ||
    elements.some((el) => el.isPassword || el.type?.toLowerCase() === "password");
  if (!hasPasswordInput) {
    return undefined;
  }

  const hasLoginSignals =
    Boolean(snapshot.hasLoginFormSignals) ||
    LOGIN_TEXT_RE.test(titleAndText) ||
    elements.some((el) => LOGIN_TEXT_RE.test(collectElementText(el)));
  const isPureRegistration =
    (Boolean(snapshot.hasRegistrationSignals) || REGISTRATION_TEXT_RE.test(titleAndText)) &&
    !LOGIN_TEXT_RE.test(snapshot.title) &&
    !elements.some((el) => /\b(sign\s*in|log\s*in|login)\b/i.test(el.text ?? el.name ?? ""));

  if (!hasLoginSignals || isPureRegistration) {
    return undefined;
  }

  const loginSignals = ["input:password"];
  if (LOGIN_TEXT_RE.test(titleAndText)) {
    const m = titleAndText.match(LOGIN_TEXT_RE)?.[0] ?? "login";
    loginSignals.push(`text:${m.toLowerCase()}`);
  }
  return {
    detected: true,
    reason: "login",
    message: HANDOVER_MESSAGES.login,
    matchedSignals: dedupeSignals(loginSignals),
  };
}

/**
 * Pure handover check from an existing BrowserObservation (no live page required).
 */
export function detectHandoverFromObservation(
  observation: Pick<BrowserObservation, "url" | "title" | "visibleTextExcerpt" | "elements">,
  options: DetectHandoverOptions = {},
): HandoverDetection | undefined {
  const elements: HandoverScanElement[] = observation.elements.map((el: DomElement) => ({
    tag: el.tag,
    type: el.type,
    id: el.id,
    name: el.name,
    text: el.text,
    ariaLabel: el.ariaLabel,
    placeholder: el.placeholder,
    isPassword: el.isPassword,
  }));
  return detectHandoverFromSnapshot(
    {
      url: observation.url,
      title: observation.title,
      visibleText: observation.visibleTextExcerpt,
      elements,
    },
    options,
  );
}

interface RawLiveHandoverScan {
  url: string;
  title: string;
  visibleText: string;
  elements: HandoverScanElement[];
  captchaSelectorsMatched: string[];
  captchaIframeUrls: string[];
  paymentGatewaySignals: string[];
  hasPasswordInput: boolean;
  hasLoginFormSignals: boolean;
  otpInputSignals: string[];
}

/**
 * Deterministic live DOM & iframe scanner on a Playwright Page.
 * Scans for CAPTCHA widgets/iframes/inputs, OTP prompts, payment gateways, and login walls.
 */
export async function detectHandover(
  page: Page,
  observation?: Pick<BrowserObservation, "url" | "title" | "visibleTextExcerpt" | "elements">,
  options: DetectHandoverOptions = {},
): Promise<HandoverDetection | undefined> {
  let liveScan: RawLiveHandoverScan | undefined;

  try {
    const evalArgs = {
      extraCaptchaSelectors: options.siteHandoverHints?.extraCaptchaSelectors ?? [],
      extraLoginModalSelectors: options.siteHandoverHints?.extraLoginModalSelectors ?? [],
    };
    liveScan = await page.evaluate(
      (args: { extraCaptchaSelectors: string[]; extraLoginModalSelectors: string[] }) => {
        const g = globalThis as unknown as DomEvalGlobal;
        const doc = g.document;
        const win = g.window;

        const isVisible = (el: DomEvalElement): boolean => {
          if (el.hidden) return false;
          if (el.getAttribute("aria-hidden") === "true") return false;
          if (el.closest(".ui-helper-hidden-accessible, .p-hidden-accessible")) return false;
          const style = win.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") return false;
          if (parseFloat(style.opacity || "1") === 0) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;

          // Guard against elements visually hidden inside collapsed/opacity-0/aria-hidden ancestors
          // (common for Angular/PrimeNG closed modals or off-screen drawers).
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

        const getClassText = (el: DomEvalElement): string => {
          if (typeof el.className === "string") return el.className;
          return el.className?.baseVal ?? "";
        };

        const captchaSelectorCandidates = [
          ".g-recaptcha",
          "[data-sitekey]",
          ".h-captcha",
          ".cf-turnstile",
          "[data-captcha]",
          'iframe[src*="recaptcha" i]',
          'iframe[src*="hcaptcha" i]',
          'iframe[src*="turnstile" i]',
          'iframe[src*="challenges.cloudflare.com" i]',
          'img[alt*="captcha" i]',
          'img[src*="captcha" i]',
          '[id*="captcha" i]',
          '[name*="captcha" i]',
          '[class*="captcha" i]',
          ...args.extraCaptchaSelectors,
        ];

        const captchaSelectorsMatched: string[] = [];
        for (const sel of captchaSelectorCandidates) {
          try {
            const matches = Array.from(doc.querySelectorAll(sel));
            if (matches.some(isVisible)) {
              captchaSelectorsMatched.push(sel);
            }
          } catch {
            // Ignore unsupported selector flags on older engines.
          }
        }

        let hasLoginFormSignals = false;
        for (const sel of args.extraLoginModalSelectors) {
          try {
            const matches = Array.from(doc.querySelectorAll(sel));
            if (matches.some(isVisible)) {
              hasLoginFormSignals = true;
              break;
            }
          } catch {
            // Ignore invalid custom selector.
          }
        }

        const captchaIframeUrls: string[] = [];
        const paymentGatewaySignals: string[] = [];
        const gatewayRe =
          /(razorpay|payu|paytm|stripe|ccavenue|billdesk|cashfree|phonepe|instamojo|netbanking)/i;

        for (const iframe of Array.from(doc.querySelectorAll("iframe"))) {
          const src = iframe.getAttribute("src") ?? "";
          if (!src) continue;
          if (/(recaptcha|hcaptcha|turnstile|challenges\.cloudflare\.com|captcha)/i.test(src)) {
            captchaIframeUrls.push(src);
          }
          const gwMatch = src.match(gatewayRe);
          if (gwMatch && gwMatch[1] && isVisible(iframe)) {
            paymentGatewaySignals.push(`iframe:${gwMatch[1].toLowerCase()}`);
          }
        }

        for (const script of Array.from(doc.querySelectorAll("script[src]"))) {
          const src = script.getAttribute("src") ?? "";
          const gwMatch = src.match(gatewayRe);
          if (gwMatch && gwMatch[1]) {
            paymentGatewaySignals.push(`script:${gwMatch[1].toLowerCase()}`);
          }
        }

        const elements: HandoverScanElement[] = [];
        const otpInputSignals: string[] = [];
        let hasPasswordInput = false;

        const interactiveNodes = Array.from(
          doc.querySelectorAll("input, button, a, select, textarea, [role='button']"),
        );
        for (const node of interactiveNodes) {
          if (!isVisible(node)) continue;
          const tag = node.tagName.toLowerCase();
          const type = (node.getAttribute("type") ?? node.type ?? "").toLowerCase();
          if (tag === "input" && type === "hidden") continue;
          const autocomplete = node.getAttribute("autocomplete") ?? node.autocomplete ?? undefined;
          const isPassword = tag === "input" && type === "password";
          if (isPassword) hasPasswordInput = true;
          if (autocomplete?.trim().toLowerCase() === "one-time-code") {
            otpInputSignals.push("autocomplete:one-time-code");
          }
          const inChrome = Boolean(
            node.closest(
              'header, nav, footer, app-header, app-footer, [role="navigation"], [role="banner"], [role="contentinfo"]',
            ) &&
              !node.closest(
                '[role="dialog"], [role="alertdialog"], [aria-modal="true"], .ui-dialog, .p-dialog, .ui-confirmdialog, .p-confirmdialog',
              ),
          );
          elements.push({
            tag,
            type: type || undefined,
            id: node.id || undefined,
            name: node.getAttribute("name") ?? node.name ?? undefined,
            text: (node.innerText ?? node.textContent ?? "").trim().slice(0, 120),
            ariaLabel: node.getAttribute("aria-label") ?? undefined,
            placeholder: node.getAttribute("placeholder") ?? node.placeholder ?? undefined,
            autocomplete,
            className: getClassText(node) || undefined,
            isPassword,
            inChrome,
          });
        }

        const visibleText = ((doc.body?.innerText ?? doc.body?.textContent ?? "") || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 4000);

        return {
          url: win.location.href,
          title: doc.title ?? "",
          visibleText,
          elements,
          captchaSelectorsMatched,
          captchaIframeUrls,
          paymentGatewaySignals,
          hasPasswordInput,
          hasLoginFormSignals,
          otpInputSignals,
        };
      },
      evalArgs,
    );
  } catch {
    // Fall back to observation-only scan if page is mid-navigation.
  }

  // Also check Playwright's frame list (covers cross-origin CAPTCHA/payment iframes).
  const extraIframeUrls: string[] = [];
  try {
    for (const frame of page.frames()) {
      const fUrl = frame.url();
      if (fUrl && fUrl !== page.url() && CAPTCHA_URL_RE.test(fUrl)) {
        extraIframeUrls.push(fUrl);
      }
    }
  } catch {
    // Ignore frame inspection errors on closing pages.
  }

  if (liveScan) {
    return detectHandoverFromSnapshot(
      {
        url: liveScan.url || observation?.url || "",
        title: liveScan.title || observation?.title || "",
        visibleText: liveScan.visibleText || observation?.visibleTextExcerpt || "",
        elements: liveScan.elements,
        captchaSelectorsMatched: liveScan.captchaSelectorsMatched,
        captchaIframeUrls: [...liveScan.captchaIframeUrls, ...extraIframeUrls],
        paymentGatewaySignals: liveScan.paymentGatewaySignals,
        hasPasswordInput: liveScan.hasPasswordInput,
        hasLoginFormSignals: liveScan.hasLoginFormSignals,
        otpInputSignals: liveScan.otpInputSignals,
      },
      options,
    );
  }

  if (observation) {
    return detectHandoverFromObservation(observation, options);
  }

  return undefined;
}
