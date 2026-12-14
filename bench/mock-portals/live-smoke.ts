import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HandoverReason, PortalId } from "./types.js";

/**
 * Non-headline Live Smoke Track (architecture-v6.1 §7.2):
 * - Strictly opt-in (`optIn: true` or CLI `--live-smoke`), NEVER runs during Vitest or headline benchmarks.
 * - Strictly read-only HTTP GET checks on public no-login citizen pages ONLY.
 * - IRCTC is explicitly PROHIBITED per §7.2 (no automated runs on live irctc.co.in).
 * - Immediately returns `reached_handover` on any CAPTCHA, OTP, login, or payment signal;
 *   never submits forms, never touches credentials/accounts/money, never attempts to bypass anti-bot gates.
 */

export type LiveSmokePortalId = Exclude<PortalId, "irctc">;

export interface LiveSmokeTarget {
  id: string;
  portal: LiveSmokePortalId;
  name: string;
  url: string;
  expectedKeywords: readonly string[];
  notes: string;
}

export const BLOCKED_LIVE_SMOKE_DOMAINS: readonly string[] = Object.freeze([
  "irctc.co.in",
  "www.irctc.co.in",
  "irctc.com",
  "www.irctc.com",
]);

export const LIVE_SMOKE_TARGETS: readonly LiveSmokeTarget[] = Object.freeze([
  {
    id: "gst_public_search",
    portal: "gst",
    name: "GST Portal — Public Search Taxpayer Page",
    url: "https://services.gst.gov.in/services/searchtp",
    expectedKeywords: ["gstin", "search taxpayer", "goods and services tax"],
    notes: "Public no-login page; typically displays an image CAPTCHA -> expected to return reached_handover.",
  },
  {
    id: "digilocker_public_home",
    portal: "digilocker",
    name: "DigiLocker — Public Landing Page",
    url: "https://www.digilocker.gov.in/",
    expectedKeywords: ["digilocker", "digital", "document"],
    notes: "Public no-login landing page only; never signs in or touches citizen accounts.",
  },
  {
    id: "umang_public_home",
    portal: "umang",
    name: "UMANG — Public Citizen Portal Landing Page",
    url: "https://web.umang.gov.in/",
    expectedKeywords: ["umang", "service", "government"],
    notes: "Public no-login landing page only; never enters mobile/MPIN/OTP.",
  },
  {
    id: "parivahan_public_home",
    portal: "parivahan",
    name: "Parivahan Sewa — Public MoRTH Landing Page",
    url: "https://parivahan.gov.in/parivahan/",
    expectedKeywords: ["parivahan", "vahan", "sarathi"],
    notes: "Public no-login landing page only per §7.2.",
  },
]);

export type LiveSmokeStatus =
  | "ok_readonly"
  | "reached_handover"
  | "refused_policy"
  | "network_error";

export interface LiveSmokeTargetResult {
  id: string;
  portal: string;
  url: string;
  status: LiveSmokeStatus;
  httpStatus?: number;
  handoverReason?: HandoverReason;
  matchedSignals?: string[];
  matchedKeywords?: string[];
  durationMs: number;
  detail: string;
}

export interface LiveSmokeReport {
  nonHeadlineTrack: true;
  readOnlyOnly: true;
  optInConfirmed: boolean;
  skipped: boolean;
  skipReason?: string;
  executedAt: string;
  results: LiveSmokeTargetResult[];
}

export type LiveSmokeFetcher = (
  url: string,
  init: { method: "GET"; signal: AbortSignal; headers: Record<string, string> },
) => Promise<{ status: number; url?: string; text(): Promise<string> }>;

export interface RunLiveSmokeOptions {
  /** Must be explicitly `true` to permit outbound read-only requests (§7.2). */
  optIn: boolean;
  /** Optional subset of target IDs or portal names. Passing `"irctc"` is explicitly refused. */
  portals?: readonly string[];
  /** Per-request timeout in ms (default 10000). */
  timeoutMs?: number;
  /** Optional custom HTTP GET fetcher (used in unit tests to avoid real network calls). */
  fetcher?: LiveSmokeFetcher;
}

const LIVE_CAPTCHA_RE =
  /(?:captcha|recaptcha|g-recaptcha|hcaptcha|turnstile|data-sitekey|verify\s+you\s+are\s+human|i'?m\s+not\s+a\s+robot|enter\s+(?:the\s+)?characters\s+shown|security\s+code)/i;
const LIVE_OTP_RE =
  /\b(one[\s-]?time\s*(password|passcode)|enter\s+(\d+[\s-]?(digit)\s+)?otp|verify\s+otp|autocomplete=["']one-time-code["']|mpin)\b/i;
const LIVE_PAYMENT_RE =
  /\b(razorpay|payu|ccavenue|billdesk|payment\s+gateway|complete\s+payment|pay\s+now)\b/i;
const LIVE_LOGIN_WALL_RE = /<input[^>]+type=["']password["']/i;

export function isBlockedLiveSmokeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    return BLOCKED_LIVE_SMOKE_DOMAINS.some(
      (blocked) => host === blocked || host.endsWith(`.${blocked}`),
    );
  } catch {
    return true;
  }
}

export function detectLiveSmokeHandover(
  url: string,
  html: string,
): { reason: HandoverReason; signals: string[] } | undefined {
  const captchaMatch = html.match(LIVE_CAPTCHA_RE);
  if (captchaMatch) {
    return { reason: "captcha", signals: [`html:${captchaMatch[0].toLowerCase()}`] };
  }
  const otpMatch = html.match(LIVE_OTP_RE);
  if (otpMatch) {
    return { reason: "otp", signals: [`html:${otpMatch[0].toLowerCase()}`] };
  }
  const payMatch = html.match(LIVE_PAYMENT_RE);
  if (payMatch) {
    return { reason: "payment", signals: [`html:${payMatch[0].toLowerCase()}`] };
  }
  if (LIVE_LOGIN_WALL_RE.test(html) && /\b(login|sign\s*in|log\s*in)\b/i.test(html)) {
    return { reason: "login", signals: ["html:password_login_wall"] };
  }
  if (/\/(login|signin|captcha|otp|payment)\b/i.test(url)) {
    const seg = url.match(/\/(login|signin|captcha|otp|payment)\b/i)?.[1]?.toLowerCase() ?? "login";
    const reason: HandoverReason =
      seg === "captcha"
        ? "captcha"
        : seg === "otp"
          ? "otp"
          : seg === "payment"
            ? "payment"
            : "login";
    return { reason, signals: [`url:${seg}`] };
  }
  return undefined;
}

async function evaluateLiveSmokeTarget(
  target: LiveSmokeTarget,
  fetcher: LiveSmokeFetcher,
  timeoutMs: number,
): Promise<LiveSmokeTargetResult> {
  const start = Date.now();
  if (isBlockedLiveSmokeUrl(target.url)) {
    return {
      id: target.id,
      portal: target.portal,
      url: target.url,
      status: "refused_policy",
      durationMs: Date.now() - start,
      detail: `Refused: domain for ${target.url} is on the live smoke blocklist (§7.2).`,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetcher(target.url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "user-agent": "Karta-LiveSmoke-ReadOnly/0.1 (non-headline health check)",
        accept: "text/html,application/xhtml+xml",
      },
    });
    const finalUrl = res.url || target.url;
    if (isBlockedLiveSmokeUrl(finalUrl)) {
      return {
        id: target.id,
        portal: target.portal,
        url: finalUrl,
        status: "refused_policy",
        httpStatus: res.status,
        durationMs: Date.now() - start,
        detail: "Refused: redirected onto a blocked domain (§7.2).",
      };
    }

    const html = await res.text();
    const handover = detectLiveSmokeHandover(finalUrl, html);
    if (handover) {
      return {
        id: target.id,
        portal: target.portal,
        url: finalUrl,
        status: "reached_handover",
        httpStatus: res.status,
        handoverReason: handover.reason,
        matchedSignals: handover.signals,
        durationMs: Date.now() - start,
        detail: `Reached ${handover.reason.toUpperCase()} handover on public page — stopped immediately with zero bypass attempts (§7.2).`,
      };
    }

    const lower = html.toLowerCase();
    const matchedKeywords = target.expectedKeywords.filter((kw) =>
      lower.includes(kw.toLowerCase()),
    );
    const ok = res.status >= 200 && res.status < 400;
    return {
      id: target.id,
      portal: target.portal,
      url: finalUrl,
      status: ok ? "ok_readonly" : "network_error",
      httpStatus: res.status,
      matchedKeywords,
      durationMs: Date.now() - start,
      detail: ok
        ? `Read-only GET succeeded (HTTP ${res.status}, matched ${matchedKeywords.length}/${target.expectedKeywords.length} keywords).`
        : `Unexpected HTTP ${res.status} on public read-only page.`,
    };
  } catch (error) {
    return {
      id: target.id,
      portal: target.portal,
      url: target.url,
      status: "network_error",
      durationMs: Date.now() - start,
      detail: `Read-only check failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs the non-headline, strictly opt-in, read-only live smoke check per §7.2.
 * Refuses to execute unless `options.optIn === true`. Never automates IRCTC or submits any form.
 */
export async function runLiveSmokeCheck(options: RunLiveSmokeOptions): Promise<LiveSmokeReport> {
  const executedAt = new Date().toISOString();

  if (options.optIn !== true) {
    return {
      nonHeadlineTrack: true,
      readOnlyOnly: true,
      optInConfirmed: false,
      skipped: true,
      skipReason:
        "Live smoke track is strictly opt-in (pass --live-smoke or optIn: true). Excluded from default tests and headline benchmarks per architecture-v6.1 §7.2.",
      executedAt,
      results: [],
    };
  }

  const results: LiveSmokeTargetResult[] = [];
  const requested = options.portals?.map((p) => p.trim().toLowerCase()).filter(Boolean);

  if (requested?.some((p) => p === "irctc" || p.includes("irctc"))) {
    results.push({
      id: "irctc_prohibited",
      portal: "irctc",
      url: "https://www.irctc.co.in/",
      status: "refused_policy",
      durationMs: 0,
      detail:
        "Refused: Automated runs on live IRCTC are explicitly prohibited per architecture-v6.1 §7.2. Use local mock replica (/portal/irctc) instead.",
    });
  }

  const selectedTargets = requested && requested.length > 0
    ? LIVE_SMOKE_TARGETS.filter(
        (t) => requested.includes(t.portal) || requested.includes(t.id.toLowerCase()),
      )
    : [...LIVE_SMOKE_TARGETS];

  const fetcher: LiveSmokeFetcher =
    options.fetcher ??
    (async (url, init) => {
      const response = await fetch(url, {
        method: init.method,
        signal: init.signal,
        headers: init.headers,
        redirect: "follow",
      });
      return {
        status: response.status,
        url: response.url,
        text: () => response.text(),
      };
    });

  const timeoutMs = options.timeoutMs ?? 10_000;
  for (const target of selectedTargets) {
    results.push(await evaluateLiveSmokeTarget(target, fetcher, timeoutMs));
  }

  return {
    nonHeadlineTrack: true,
    readOnlyOnly: true,
    optInConfirmed: true,
    skipped: false,
    executedAt,
    results,
  };
}

const isMainModule =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isMainModule) {
  const hasFlag = process.argv.includes("--live-smoke");
  const portalsIdx = process.argv.indexOf("--portals");
  const portalsArg = portalsIdx >= 0 ? process.argv[portalsIdx + 1] : undefined;
  const portals = portalsArg ? portalsArg.split(",").map((s) => s.trim()).filter(Boolean) : undefined;

  const report = await runLiveSmokeCheck({ optIn: hasFlag, portals });
  console.log(JSON.stringify(report, null, 2));
  if (report.skipped) {
    process.exitCode = 2;
  }
}
