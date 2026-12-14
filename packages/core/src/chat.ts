import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import * as p from "@clack/prompts";
import {
  getDefaultConfigPath,
  isTrustedConfigPath,
  loadConfig,
  type AgentRunResult,
  type AgentStepEvent,
  type ApprovalHandler,
  type ClarifyHandler,
  type ConfigTrust,
  type HandoverHandler,
  type KartaConfig,
} from "@anvikta-labs/karta-shared";
import {
  createDefaultKeyStore,
  createKartaBrain,
  LlamaServerManager,
  type KartaBrain,
  type KeyStore,
  type LocalEndpointConfig,
} from "@anvikta-labs/karta-brain";
import { EdgeBrowserDriver } from "@anvikta-labs/karta-drivers";
import { isKillSwitchPhrase } from "@anvikta-labs/karta-voice-nlu";
import { AuditLog } from "./audit-log.js";
import {
  answerDirectly,
  routeChatTurn,
  type ChatHistoryMessage,
} from "./chat-router.js";
import { runBrowserAgentTask } from "./executor.js";
import { runSetupWizard } from "./setup.js";

// ============================================================================
// ANSI Terminal Helpers (clean Claude Code-style aesthetic, zero extra deps)
// ============================================================================

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

interface Palette {
  bold: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  white: (s: string) => string;
}

function createPalette(useColor: boolean): Palette {
  if (!useColor) {
    const id = (s: string) => s;
    return { bold: id, dim: id, cyan: id, green: id, yellow: id, red: id, white: id };
  }
  return {
    bold: (s) => `\x1b[1m${s}\x1b[0m`,
    dim: (s) => `\x1b[2m${s}\x1b[0m`,
    cyan: (s) => `\x1b[36m${s}\x1b[0m`,
    green: (s) => `\x1b[32m${s}\x1b[0m`,
    yellow: (s) => `\x1b[33m${s}\x1b[0m`,
    red: (s) => `\x1b[31m${s}\x1b[0m`,
    white: (s) => `\x1b[97m${s}\x1b[0m`,
  };
}

function truncateToTerminalWidth(text: string, maxCols: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxCols) return clean;
  if (maxCols <= 4) return clean.slice(0, Math.max(0, maxCols));
  return `${clean.slice(0, maxCols - 1)}…`;
}

export class AgentSpinner {
  private readonly stream: NodeJS.WriteStream;
  private readonly isTty: boolean;
  private readonly palette: Palette;
  private timer?: ReturnType<typeof setInterval>;
  private frameIndex = 0;
  private startedAt = 0;
  private message = "";
  private active = false;

  constructor(stream: NodeJS.WriteStream = process.stdout) {
    this.stream = stream;
    this.isTty = Boolean(stream.isTTY) && !process.env.CI;
    this.palette = createPalette(this.isTty && !process.env.NO_COLOR);
  }

  start(message: string): void {
    this.message = message;
    this.startedAt = Date.now();
    this.frameIndex = 0;
    this.active = true;
    if (!this.isTty) {
      this.stream.write(`  ... ${message}\n`);
      return;
    }
    this.render();
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (!this.active) return;
        this.frameIndex = (this.frameIndex + 1) % SPINNER_FRAMES.length;
        this.render();
      }, 80);
      this.timer.unref?.();
    }
  }

  update(message: string): void {
    const trimmed = message.trim();
    if (!trimmed || trimmed === this.message) return;
    this.message = trimmed;
    if (!this.active) {
      this.start(trimmed);
      return;
    }
    if (!this.isTty) {
      this.stream.write(`  ... ${trimmed}\n`);
      return;
    }
    this.render();
  }

  commit(
    kind: "ok" | "info" | "warn" | "retry",
    message: string,
    nextStatus?: string,
  ): void {
    const wasActive = this.active;
    this.clearLine();
    const prefix =
      kind === "ok"
        ? this.palette.green("✓")
        : kind === "warn"
          ? this.palette.yellow("!")
          : kind === "retry"
            ? this.palette.dim("↻")
            : this.palette.cyan("•");
    const cols = Math.max(40, (this.stream.columns || 90) - 6);
    const lineText = truncateToTerminalWidth(message, cols);
    const rendered =
      kind === "warn" ? this.palette.yellow(lineText) : this.palette.dim(lineText);
    this.stream.write(`  ${prefix} ${rendered}\n`);

    if (nextStatus) {
      this.message = nextStatus;
      if (wasActive && this.isTty) {
        this.render();
      } else if (!wasActive) {
        this.start(nextStatus);
      }
    } else if (wasActive && this.isTty) {
      this.render();
    }
  }

  pause(): void {
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.clearLine();
  }

  resume(message?: string): void {
    this.start(message ?? (this.message || "Working…"));
  }

  stop(): void {
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.clearLine();
  }

  private clearLine(): void {
    if (this.isTty) {
      this.stream.write("\r\x1b[2K");
    }
  }

  private render(): void {
    if (!this.isTty || !this.active) return;
    const frame = SPINNER_FRAMES[this.frameIndex] ?? "⠋";
    const elapsedSec = ((Date.now() - this.startedAt) / 1000).toFixed(1);
    const suffix = ` (${elapsedSec}s)`;
    const cols = Math.max(32, (this.stream.columns || 90) - suffix.length - 6);
    const label = truncateToTerminalWidth(this.message, cols);
    this.stream.write(
      `\r\x1b[2K  ${this.palette.cyan(frame)} ${label}${this.palette.dim(suffix)}`,
    );
  }
}

// ============================================================================
// Smart Target Routing (No --url / --mode flags required from the user!)
// ============================================================================

export interface ResolvedChatTarget {
  startUrl: string;
  label: string;
  reusingCurrentPage: boolean;
}

const IRCTC_TRAIN_SEARCH_URL = "https://www.irctc.co.in/nget/train-search";
const IRCTC_CHARTS_URL = "https://www.irctc.co.in/online-charts/";
const DEFAULT_SEARCH_URL = "https://duckduckgo.com";

const EXPLICIT_URL_RE = /https?:\/\/[^\s"'<>]+/i;

const KNOWN_BARE_DOMAIN_RE =
  /\b((?:www\.)?(?:irctc\.co\.in|amazon\.in|amazon\.com|flipkart\.com|wikipedia\.org|en\.wikipedia\.org|youtube\.com|github\.com|duckduckgo\.com|google\.com|makemytrip\.com|goibibo\.com|cleartrip\.com|zomato\.com|swiggy\.com|myntra\.com|bookmyshow\.com|ndtv\.com|timesofindia\.indiatimes\.com)(?:\/[^\s"'<>]*)?)\b/i;

const IRCTC_INTENT_RE =
  /\b(irctc|trains?|railways?|shatabdi|rajdhani|vande\s*bharat|duronto|garib\s*rath|tejas|jan\s*shatabdi|tatkal|sleeper|chair\s*car|berth|quota|pnr|ndls|bct|hwh|csmt|station|rail|train\s*schedule|train\s*chart|vacancy|3a|2a|1a|cc|sl|ec)\b/i;

const IRCTC_CHARTS_RE = /\b(train\s*charts?|charts?\s*\/?\s*vacancy|reservation\s*chart)\b/i;

const SITE_KEYWORDS: ReadonlyArray<{ pattern: RegExp; url: string; host: string; label: string }> = [
  { pattern: /\b(wikipedia|wiki)\b/i, url: "https://en.wikipedia.org", host: "wikipedia.org", label: "Wikipedia" },
  { pattern: /\bamazon\b/i, url: "https://www.amazon.in", host: "amazon.in", label: "Amazon" },
  { pattern: /\bflipkart\b/i, url: "https://www.flipkart.com", host: "flipkart.com", label: "Flipkart" },
  { pattern: /\byoutube\b/i, url: "https://www.youtube.com", host: "youtube.com", label: "YouTube" },
  { pattern: /\bgithub\b/i, url: "https://github.com", host: "github.com", label: "GitHub" },
  { pattern: /\bduckduckgo\b/i, url: "https://duckduckgo.com", host: "duckduckgo.com", label: "DuckDuckGo" },
];

function safeHostname(rawUrl?: string): string | undefined {
  if (!rawUrl || rawUrl === "about:blank") return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function isSameSite(hostA: string, hostB: string): boolean {
  const a = hostA.replace(/^www\./, "").toLowerCase();
  const b = hostB.replace(/^www\./, "").toLowerCase();
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/**
 * Resolves the best starting URL for a natural-language user prompt in `pnpm start`,
 * preserving the currently open page for conversational follow-ups.
 */
export function resolveChatTarget(command: string, currentUrl?: string): ResolvedChatTarget {
  const trimmed = command.trim();
  const currentHost = safeHostname(currentUrl);

  // 1. Explicit full URL mentioned in the prompt
  const explicitUrlMatch = trimmed.match(EXPLICIT_URL_RE);
  if (explicitUrlMatch) {
    const cleaned = explicitUrlMatch[0].replace(/[.,!?;:)\]]+$/, "");
    const host = safeHostname(cleaned) ?? cleaned;
    return {
      startUrl: cleaned,
      label: host,
      reusingCurrentPage: Boolean(currentUrl && currentUrl === cleaned),
    };
  }

  // 2. Recognizable bare domain mentioned in the prompt (e.g. "irctc.co.in", "amazon.in")
  const bareDomainMatch = trimmed.match(KNOWN_BARE_DOMAIN_RE);
  if (bareDomainMatch && bareDomainMatch[1]) {
    const rawDomain = bareDomainMatch[1].replace(/[.,!?;:)\]]+$/, "");
    const lowerDomain = rawDomain.toLowerCase();
    if (
      (lowerDomain === "irctc.co.in" || lowerDomain === "www.irctc.co.in") &&
      !IRCTC_CHARTS_RE.test(trimmed)
    ) {
      if (currentUrl && currentHost && isSameSite(currentHost, "irctc.co.in")) {
        return { startUrl: currentUrl, label: "IRCTC", reusingCurrentPage: true };
      }
      return { startUrl: IRCTC_TRAIN_SEARCH_URL, label: "IRCTC", reusingCurrentPage: false };
    }
    const url = `https://${rawDomain}`;
    const host = safeHostname(url) ?? rawDomain;
    return {
      startUrl: url,
      label: host,
      reusingCurrentPage: Boolean(currentUrl && currentHost && isSameSite(currentHost, host)),
    };
  }

  // 3. Explicit named popular websites (Wikipedia, Amazon, Flipkart, YouTube, GitHub)
  for (const site of SITE_KEYWORDS) {
    if (site.pattern.test(trimmed)) {
      if (currentUrl && currentHost && isSameSite(currentHost, site.host)) {
        return { startUrl: currentUrl, label: site.label, reusingCurrentPage: true };
      }
      return { startUrl: site.url, label: site.label, reusingCurrentPage: false };
    }
  }

  // 4. IRCTC / Indian Railways train intent
  if (IRCTC_INTENT_RE.test(trimmed)) {
    if (IRCTC_CHARTS_RE.test(trimmed)) {
      if (currentUrl && currentUrl.toLowerCase().includes("/online-charts")) {
        return { startUrl: currentUrl, label: "IRCTC Charts", reusingCurrentPage: true };
      }
      return { startUrl: IRCTC_CHARTS_URL, label: "IRCTC Charts", reusingCurrentPage: false };
    }
    if (currentUrl && currentHost && isSameSite(currentHost, "irctc.co.in")) {
      return { startUrl: currentUrl, label: "IRCTC", reusingCurrentPage: true };
    }
    return { startUrl: IRCTC_TRAIN_SEARCH_URL, label: "IRCTC", reusingCurrentPage: false };
  }

  // 5. Conversational follow-up on the currently open page
  if (currentUrl && currentHost) {
    return {
      startUrl: currentUrl,
      label: currentHost.replace(/^www\./, ""),
      reusingCurrentPage: true,
    };
  }

  // 6. General web search fallback
  return {
    startUrl: DEFAULT_SEARCH_URL,
    label: "web search",
    reusingCurrentPage: false,
  };
}

// ============================================================================
// Human-Friendly Step Translation & Result/Error Formatting
// ============================================================================

export function describePageUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host.endsWith("irctc.co.in")) {
      if (pathname.includes("train-list")) return "IRCTC train results";
      if (pathname.includes("train-search")) return "IRCTC train search";
      if (pathname.includes("online-charts")) return "IRCTC train charts";
      return "IRCTC";
    }
    return host;
  } catch {
    return "page";
  }
}

export function cleanPlanThought(summary: string): { decision: string; thought: string } {
  const match = summary.match(/^([a-z_]+):\s*([\s\S]*)$/i);
  if (match && match[1]) {
    return {
      decision: match[1].toLowerCase(),
      thought: (match[2] ?? "").trim(),
    };
  }
  return { decision: "action", thought: summary.trim() };
}

function formatExtractedValue(value: unknown, indent = "  "): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [`${indent}${trimmed}`] : [];
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return [`${indent}${String(value)}`];
  }
  if (Array.isArray(value)) {
    const lines: string[] = [];
    for (const item of value.slice(0, 25)) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const parts = Object.entries(item as Record<string, unknown>)
          .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== "")
          .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
        if (parts.length > 0) lines.push(`${indent}• ${parts.join(" · ")}`);
      } else if (item !== null && item !== undefined && String(item).trim() !== "") {
        lines.push(`${indent}• ${String(item).trim()}`);
      }
    }
    if (value.length > 25) {
      lines.push(`${indent}… and ${value.length - 25} more`);
    }
    return lines;
  }
  if (typeof value === "object") {
    const lines: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      if (typeof v === "object") {
        const sub = formatExtractedValue(v, `${indent}  `);
        if (sub.length > 0) {
          lines.push(`${indent}${k}:`);
          lines.push(...sub);
        }
      } else if (String(v).trim() !== "") {
        lines.push(`${indent}${k}: ${String(v).trim()}`);
      }
    }
    return lines;
  }
  return [];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasTokenInReply(replyLower: string, token: string): boolean {
  if (!token) return true;
  if (/^\d+$/.test(token)) {
    return new RegExp(`(?:^|[^0-9])${escapeRegExp(token)}(?:$|[^0-9])`).test(replyLower);
  }
  return replyLower.includes(token);
}

function extractSignificantTokens(rawLower: string): string[] {
  return rawLower
    .split(/[^a-z0-9]+/i)
    .filter((t) => t.length >= 3 || /^\d+$/.test(t) || /^\d+[a-z]$|^[a-z]\d+$/i.test(t));
}

const NEW_DETAIL_TOKEN_RE =
  /(?:₹|\brs\.?|\binr\b|\b\d{1,2}:\d{2}\b|\b(?:avl|available|rac|wl\d*|gnwl|pqwl|rlwl|regret|cancelled|not\s+available)\b)/i;

function isSingleStringItemCovered(replyLower: string, itemRaw: string): boolean {
  const raw = itemRaw.trim().toLowerCase();
  if (!raw) return true;
  if (/^\d+$/.test(raw)) {
    return hasTokenInReply(replyLower, raw);
  }
  if (replyLower.includes(raw)) return true;

  const tokens = extractSignificantTokens(raw);
  if (tokens.length > 0 && tokens.every((t) => hasTokenInReply(replyLower, t))) {
    return true;
  }

  // If the item identifies an entity by a distinctive 4+ digit code (e.g. "RJPB Tejas Raj (12310)")
  // that is already in replyHinglish, and introduces no new time/fare/availability details, treat as covered.
  const distinctIds = raw.match(/\b\d{4,}\b/g);
  if (distinctIds && distinctIds.length > 0) {
    const allNumbers = raw.match(/\d+/g) ?? [];
    const allNumbersCovered = allNumbers.every((n) => hasTokenInReply(replyLower, n));
    if (allNumbersCovered && !NEW_DETAIL_TOKEN_RE.test(raw)) {
      return true;
    }
  }

  return false;
}

function isValueCoveredInReply(replyLower: string, value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const str = String(value);
    if (isSingleStringItemCovered(replyLower, str)) return true;

    if (typeof value === "string") {
      // Multi-item list (comma / semicolon / newline separated): covered if every item is covered.
      const items = str
        .split(/[,;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length >= 2 && items.every((item) => isSingleStringItemCovered(replyLower, item))) {
        return true;
      }

      // High-overlap paraphrase check (requires 100% of numeric tokens and >=80% overall token match).
      const raw = str.trim().toLowerCase();
      const tokens = extractSignificantTokens(raw);
      const numericTokens = tokens.filter((t) => /\d/.test(t));
      if (
        tokens.length >= 6 &&
        numericTokens.every((t) => hasTokenInReply(replyLower, t))
      ) {
        const matched = tokens.filter((t) => hasTokenInReply(replyLower, t)).length;
        if (matched / tokens.length >= 0.8) {
          return true;
        }
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.length === 0 || value.every((item) => isValueCoveredInReply(replyLower, item));
  }
  if (typeof value === "object") {
    const vals = Object.values(value as Record<string, unknown>);
    return vals.length === 0 || vals.every((v) => isValueCoveredInReply(replyLower, v));
  }
  return false;
}

function humanizeFieldLabel(key: string): string {
  const cleaned = key
    .replace(/^(?:sample|example)[_\s-]+(?=[a-z])/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return key.trim();
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Formats an AgentRunResult into clean, end-user-ready text (no raw JSON dumps).
 */
export function formatAgentResultForUser(
  result: AgentRunResult,
  options: { debug?: boolean } = {},
): { kind: "success" | "handover" | "clarify" | "stopped" | "error"; text: string; debugNote?: string } {
  const debugNote = options.debug
    ? `[debug] status=${result.status} steps=${result.stepsTaken} duration=${((result.durationMs ?? 0) / 1000).toFixed(1)}s url=${result.finalUrl ?? "none"}${result.error ? ` error=${result.error}` : ""}`
    : undefined;

  if (result.status === "completed") {
    const reply = (result.replyHinglish || "Done.").trim();
    const replyLower = reply.toLowerCase();
    const lines: string[] = [reply];

    // Append structured extractedData ONLY when it adds genuinely new info not already in replyHinglish
    const entries = Object.entries(result.extractedData ?? {}).filter(
      ([, v]) => v !== null && v !== undefined && String(v).trim() !== "",
    );
    if (entries.length > 0) {
      const extraBlocks: string[] = [];
      for (const [key, val] of entries) {
        if (isValueCoveredInReply(replyLower, val)) continue;
        const formatted = formatExtractedValue(val, "  ");
        if (formatted.length === 0) continue;
        const label = humanizeFieldLabel(key);
        extraBlocks.push(
          formatted.length === 1 && !formatted[0]!.trim().startsWith("•")
            ? `${label}: ${formatted[0]!.trim()}`
            : `${label}:\n${formatted.join("\n")}`,
        );
      }
      if (extraBlocks.length > 0) {
        lines.push("", ...extraBlocks);
      }
    }

    return { kind: "success", text: lines.join("\n"), debugNote };
  }

  if (result.status === "handover") {
    const reasonText =
      result.replyHinglish?.trim() ||
      "This step needs your direct input in the browser (login, CAPTCHA, OTP, or payment).";
    return {
      kind: "handover",
      text: `${reasonText}\nComplete it in Edge, then type your next instruction (or type /new to start fresh).`,
      debugNote,
    };
  }

  if (result.status === "needs_clarification") {
    return {
      kind: "clarify",
      text: result.clarifyQuestion || result.replyHinglish || "Could you share a bit more detail?",
      debugNote,
    };
  }

  if (result.status === "stopped") {
    return {
      kind: "stopped",
      text: result.replyHinglish || "Stopped.",
      debugNote,
    };
  }

  if (result.status === "blocked") {
    const raw = (result.error ?? result.replyHinglish ?? "").toLowerCase();
    if (raw.includes("book") || raw.includes("payment") || raw.includes("maxtier") || raw.includes("t2") || raw.includes("t3")) {
      return {
        kind: "error",
        text: "Stopped for your safety — I don't perform bookings, logins, or payments automatically. You can finish that directly in Edge.",
        debugNote,
      };
    }
    if (raw.includes("domain") || raw.includes("host")) {
      return {
        kind: "error",
        text: "Stopped for safety — that link tried to open a different website. If you want to go there, ask me directly with the site name.",
        debugNote,
      };
    }
    return {
      kind: "error",
      text: "Couldn't complete that step due to a safety check. Try rephrasing your instruction.",
      debugNote,
    };
  }

  return {
    kind: "error",
    text: formatFriendlyError(result.error ?? result.replyHinglish),
    debugNote,
  };
}

/**
 * Converts low-level network/Playwright/LLM errors into calm, human-readable messages.
 */
export function formatFriendlyError(rawError: unknown): string {
  const msg = rawError instanceof Error ? rawError.message : String(rawError ?? "");
  const lower = msg.toLowerCase();

  if (!msg.trim()) {
    return "Something went wrong — please try again.";
  }
  if (lower.includes("exceeded maxsteps") || lower.includes("steps mein poora nahi")) {
    return "Something went wrong — it took too many steps to finish. Try being a bit more specific, or continue from the current page.";
  }
  if (
    lower.includes("err_name_not_resolved") ||
    lower.includes("err_internet_disconnected") ||
    lower.includes("econnrefused") ||
    lower.includes("fetch failed") ||
    lower.includes("network")
  ) {
    return "Something went wrong — couldn't connect to the website or model service. Check your connection and try again.";
  }
  if (lower.includes("429") || lower.includes("quota") || lower.includes("rate limit")) {
    return "Something went wrong — the AI provider rate limit was hit. Wait a moment and try again.";
  }
  if (lower.includes("api key") || lower.includes("401") || lower.includes("403") || lower.includes("unauthorized")) {
    return "Something went wrong — your AI provider key looks invalid or expired. Run `pnpm karta setup` to update it.";
  }
  if (
    lower.includes("target page, context or browser has been closed") ||
    lower.includes("browser has been closed") ||
    lower.includes("target closed")
  ) {
    return "The browser window was closed. Send your instruction again and I'll reopen it.";
  }
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return "Something went wrong — the website took too long to respond. Please try again.";
  }
  if (lower.includes("llama-server") || lower.includes("gguf") || lower.includes("model file")) {
    return "Something went wrong starting the local model. Run `pnpm karta setup` to check your local setup.";
  }
  if (lower.includes("abort")) {
    return "Stopped.";
  }
  return "Something went wrong — couldn't complete that request. Please try again or rephrase your instruction.";
}

// ============================================================================
// Interactive Agent Session (`pnpm start`)
// ============================================================================

export interface InteractiveAgentOptions {
  configPath?: string;
  keyStore?: KeyStore;
  initialPrompt?: string;
  maxSteps?: number;
  auditDbPath?: string;
  debug?: boolean;
}

function resolveAuditPath(configPath: string, override?: string): string {
  if (override?.trim()) return path.resolve(override.trim());
  return path.join(path.dirname(configPath), "audit.sqlite");
}

function loadSessionConfig(configPath: string): {
  config: KartaConfig;
  exists: boolean;
  trust: ConfigTrust;
  trustedCustomProviderOrigins: Map<string, string>;
} {
  const trustedCustomProviderOrigins = new Map<string, string>();
  if (isTrustedConfigPath(configPath)) {
    const loaded = loadConfig(configPath, { trust: "trusted" });
    return {
      config: loaded.config,
      exists: loaded.exists,
      trust: loaded.trust,
      trustedCustomProviderOrigins,
    };
  }
  const trusted = loadConfig(getDefaultConfigPath(), { trust: "trusted" });
  for (const [id, cfg] of Object.entries(trusted.config.custom_providers)) {
    trustedCustomProviderOrigins.set(id.toLowerCase(), new URL(cfg.baseURL).origin);
  }
  const loaded = loadConfig(configPath, {
    trust: "external",
    trustedCostGuard: trusted.config.cost_guard,
  });
  return {
    config: loaded.config,
    exists: loaded.exists,
    trust: loaded.trust,
    trustedCustomProviderOrigins,
  };
}

function printWelcomeBanner(
  out: NodeJS.WriteStream,
  palette: Palette,
  plannerSpec: string,
  fastSpec: string,
): void {
  const isTty = Boolean(out.isTTY);
  const titleLine = "Karta  ·  Computer-Use Agent";
  const modelLine = `Planner: ${plannerSpec}  ·  Fast: ${fastSpec}`;
  const innerWidth = Math.max(titleLine.length, modelLine.length) + 4;
  const top = `╭${"─".repeat(innerWidth)}╮`;
  const bottom = `╰${"─".repeat(innerWidth)}╯`;
  const pad = (text: string) => `  ${text}${" ".repeat(Math.max(0, innerWidth - text.length - 2))}`;

  out.write("\n");
  if (isTty) {
    out.write(`${palette.cyan(top)}\n`);
    out.write(`${palette.cyan("│")}${palette.bold(palette.white(pad(titleLine)))}${palette.cyan("│")}\n`);
    out.write(`${palette.cyan("│")}${palette.dim(pad(modelLine))}${palette.cyan("│")}\n`);
    out.write(`${palette.cyan(bottom)}\n`);
  } else {
    out.write(`${titleLine}\n${modelLine}\n`);
  }
  out.write(
    `${palette.dim("  Type what you want in Hinglish or English. Commands: /new · /status · /help · /exit")}\n\n`,
  );
}

function readSingleLine(
  promptText: string,
  onSigint?: () => void,
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    });

    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(value);
    };

    rl.on("SIGINT", () => {
      process.stdout.write("\n");
      onSigint?.();
      finish(null);
    });
    rl.on("close", () => finish(null));
    rl.question(promptText, (answer) => finish(answer));
  });
}

/**
 * Starts the conversational Claude Code-style Karta agent REPL (`pnpm start`).
 */
export async function runInteractiveAgentSession(
  options: InteractiveAgentOptions = {},
): Promise<number> {
  const out = process.stdout;
  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const palette = createPalette(isTty && !process.env.NO_COLOR);
  const configPath = options.configPath ?? getDefaultConfigPath();
  const keyStore = options.keyStore ?? createDefaultKeyStore();
  // 0 = unlimited steps in interactive chat (guarded by stuck detection, cost guard, and Ctrl+C)
  const maxSteps = options.maxSteps ?? 0;
  let debug = Boolean(options.debug);

  // First-run convenience: offer interactive setup if config.yaml doesn't exist yet
  if (!fs.existsSync(configPath) && isTty) {
    out.write(`\n${palette.yellow("!")} Karta isn't set up yet.\n`);
    const shouldSetup = await p.confirm({
      message: "Run the quick setup wizard now?",
      initialValue: true,
    });
    if (p.isCancel(shouldSetup) || !shouldSetup) {
      out.write(`${palette.dim("Run `pnpm karta setup` anytime to configure Karta.")}\n`);
      return 0;
    }
    const setupCode = await runSetupWizard({ configPath, keyStore });
    if (setupCode !== 0 && !fs.existsSync(configPath)) {
      return setupCode;
    }
  }

  const { config, trust, trustedCustomProviderOrigins } = loadSessionConfig(configPath);
  const previewBrain = createKartaBrain({
    config,
    keyStore,
    configTrust: trust,
    trustedCustomProviderOrigins,
  });

  const plannerRes = previewBrain.resolveRole("planner");
  const fastRes = previewBrain.resolveRole("fast");
  printWelcomeBanner(
    out,
    palette,
    plannerRes.effectiveSpec,
    fastRes.effectiveSpec,
  );

  const llama = new LlamaServerManager(config.local, {
    hardwareProfile: previewBrain.hardware,
    configTrust: trust,
  });
  const auditDbPath = resolveAuditPath(configPath, options.auditDbPath);
  const auditLog = new AuditLog(auditDbPath);
  let driver: EdgeBrowserDriver | undefined;
  let brain: KartaBrain = previewBrain;
  const chatHistory: ChatHistoryMessage[] = [];
  const spinner = new AgentSpinner(out);

  const pushChatHistory = (userText: string, assistantText: string): void => {
    chatHistory.push(
      { role: "user", content: userText.slice(0, 600) },
      { role: "assistant", content: assistantText.slice(0, 1200) },
    );
    while (chatHistory.length > 8) {
      chatHistory.shift();
    }
  };

  const getCurrentBrowserUrl = async (): Promise<string | undefined> => {
    if (!driver) return undefined;
    try {
      const liveUrl = await driver.currentUrl();
      return liveUrl && liveUrl !== "about:blank" ? liveUrl : undefined;
    } catch {
      await driver.close().catch(() => undefined);
      driver = undefined;
      return undefined;
    }
  };

  const printSuccessReply = (text: string, debugNote?: string): void => {
    out.write("\n");
    const lines = text.split("\n");
    out.write(`${palette.green("●")} ${lines[0]}\n`);
    for (const line of lines.slice(1)) {
      out.write(`  ${line}\n`);
    }
    if (debugNote) {
      out.write(`${palette.dim(`  ${debugNote}`)}\n`);
    }
    out.write("\n");
  };

  const ensureBrowserOpen = async (): Promise<{ driver: EdgeBrowserDriver; currentUrl?: string }> => {
    if (driver) {
      try {
        const liveUrl = await driver.currentUrl();
        return { driver, currentUrl: liveUrl };
      } catch {
        // User manually closed the Edge window — cleanly relaunch a fresh one.
        await driver.close().catch(() => undefined);
        driver = undefined;
      }
    }
    spinner.update("Launching browser…");
    const fresh = new EdgeBrowserDriver({ headless: false });
    await fresh.launch();
    driver = fresh;
    return { driver: fresh, currentUrl: undefined };
  };

  try {
    // Warm up local llama-server once for the entire session so turns feel instant
    const uniqueLocalAliases = new Set<string>();
    for (const r of ["fast", "planner"] as const) {
      const res = previewBrain.resolveRole(r);
      if (res.mode === "model" && res.provider === "local" && res.modelId) {
        uniqueLocalAliases.add(res.modelId);
      }
    }

    if (uniqueLocalAliases.size > 0) {
      spinner.start("Starting local model…");
      const localEndpoints: Record<string, LocalEndpointConfig> = Object.create(null);
      for (const alias of uniqueLocalAliases) {
        const started = await llama.start({ modelAlias: alias });
        localEndpoints[alias] = { baseURL: started.baseURL, apiKey: started.apiKey };
      }
      brain = createKartaBrain({
        config,
        keyStore,
        localEndpoints,
        configTrust: trust,
        trustedCustomProviderOrigins,
      });
      spinner.stop();
    }

    const executeInstruction = async (instruction: string): Promise<void> => {
      if (isKillSwitchPhrase(instruction)) {
        out.write(`${palette.dim("  Stopped.")}\n\n`);
        return;
      }

      const abortController = new AbortController();
      const onSigintDuringRun = () => {
        if (!abortController.signal.aborted) {
          abortController.abort();
          spinner.update("Stopping…");
        }
      };
      process.on("SIGINT", onSigintDuringRun);

      let pendingDecision: string | undefined;
      let lastObservedLabel = "";

      const approvalHandler: ApprovalHandler = async (request) => {
        spinner.pause();
        out.write("\n");
        const confirmed = await p.confirm({
          message: request.summaryHinglish,
          initialValue: false,
        });
        const approved = !p.isCancel(confirmed) && Boolean(confirmed);
        spinner.resume(approved ? "Continuing…" : "Cancelling action…");
        return {
          approved,
          channel: "cli",
          reason: approved ? undefined : "User declined action.",
          respondedAt: new Date().toISOString(),
        };
      };

      const handoverHandler: HandoverHandler = async (detection) => {
        spinner.pause();
        out.write(`\n  ${palette.yellow("!")} ${detection.message}\n`);
        const cont = await p.confirm({
          message: "Completed in Edge? (Yes to continue, No to pause here)",
          initialValue: false,
        });
        if (p.isCancel(cont) || !cont) {
          return "abort";
        }
        spinner.resume("Checking updated page…");
        return "continue";
      };

      const clarifyHandler: ClarifyHandler = async (questionHinglish) => {
        spinner.pause();
        out.write("\n");
        const answer = await p.text({
          message: questionHinglish,
          placeholder: "Type your answer (Esc to cancel)",
        });
        if (p.isCancel(answer)) return null;
        const trimmed = String(answer ?? "").trim();
        if (!trimmed) return null;
        spinner.resume("Got it, continuing…");
        return trimmed;
      };

      const onStep = (ev: AgentStepEvent): void => {
        if (ev.phase === "observe") {
          const urlMatch = ev.summary.match(/https?:\/\/\S+/i);
          const pageLabel = urlMatch ? describePageUrl(urlMatch[0]) : "page";
          lastObservedLabel = pageLabel;
          spinner.update(`Reading ${pageLabel}…`);
          return;
        }

        if (ev.phase === "plan") {
          const { decision, thought } = cleanPlanThought(ev.summary);
          if (decision === "done") {
            pendingDecision = undefined;
            spinner.update("Preparing answer…");
          } else if (decision === "handover") {
            pendingDecision = undefined;
            spinner.update("Checking page handover…");
          } else if (decision === "clarify") {
            pendingDecision = undefined;
            spinner.update("Need a quick detail…");
          } else {
            pendingDecision = thought || "Taking next step";
            spinner.update(`${pendingDecision}…`);
          }
          return;
        }

        if (ev.phase === "policy") {
          if (ev.summary.toLowerCase().includes("blocked")) {
            spinner.commit("warn", pendingDecision ? `Blocked: ${pendingDecision}` : "Action blocked by safety policy");
            pendingDecision = undefined;
          }
          return;
        }

        if (ev.phase === "act") {
          const isOk = /->\s*ok\b/i.test(ev.summary);
          const label = pendingDecision ?? ev.summary.replace(/\s*->.*$/, "").trim();
          pendingDecision = undefined;
          if (isOk) {
            spinner.commit("ok", label, lastObservedLabel ? `Checking ${lastObservedLabel}…` : "Checking page…");
          } else {
            spinner.commit("retry", `Retrying: ${label}`, "Adjusting approach…");
          }
          return;
        }

        if (ev.phase === "verify") {
          if (!/->\s*passed\b/i.test(ev.summary)) {
            spinner.update("Verifying page update…");
          }
          return;
        }
      };

      try {
        spinner.start("Thinking…");

        // Route BEFORE launching Edge: math, greetings, general Q&A, and coding stay browser-free!
        const existingUrl = await getCurrentBrowserUrl();
        const routed = await routeChatTurn({
          command: instruction,
          brain,
          currentUrl: existingUrl,
          history: chatHistory,
          abortSignal: abortController.signal,
        });

        if (routed.route === "direct") {
          let replyText = routed.directReply;
          let debugMeta = `route=direct source=${routed.source} reason=${routed.reason}`;
          if (routed.provider && routed.modelId) {
            debugMeta += ` model=${routed.provider}:${routed.modelId}`;
          }

          if (!replyText) {
            const direct = await answerDirectly({
              command: instruction,
              brain,
              role: routed.directRole ?? "planner",
              history: chatHistory,
              abortSignal: abortController.signal,
            });
            replyText = direct.reply;
            debugMeta = `route=direct source=${routed.source} reason=${routed.reason} model=${direct.provider}:${direct.modelId} duration=${((routed.durationMs + direct.durationMs) / 1000).toFixed(1)}s`;
          } else {
            debugMeta += ` duration=${(routed.durationMs / 1000).toFixed(1)}s`;
          }

          spinner.stop();
          pushChatHistory(instruction, replyText);
          printSuccessReply(replyText, debug ? `[debug] ${debugMeta}` : undefined);
          return;
        }

        // Only launch / attach to Edge when the task genuinely needs the browser
        const { driver: activeDriver, currentUrl } = await ensureBrowserOpen();
        const target = resolveChatTarget(instruction, currentUrl);

        if (!target.reusingCurrentPage) {
          spinner.update(`Opening ${target.label}…`);
        } else {
          spinner.update(`Working on ${target.label}…`);
        }

        const result = await runBrowserAgentTask({
          command: instruction,
          brain,
          driver: activeDriver,
          auditLog,
          startUrl: target.startUrl,
          mode: "open_ended",
          maxSteps,
          approvalHandler,
          handoverHandler,
          clarifyHandler,
          onStep,
          abortSignal: abortController.signal,
        });

        spinner.stop();
        const formatted = formatAgentResultForUser(result, { debug });
        if (formatted.kind === "success") {
          pushChatHistory(instruction, formatted.text);
          printSuccessReply(formatted.text, formatted.debugNote);
        } else {
          out.write("\n");
          if (formatted.kind === "handover") {
            out.write(`${palette.yellow("⚠")} ${formatted.text}\n`);
          } else if (formatted.kind === "clarify") {
            out.write(`${palette.cyan("?")} ${formatted.text}\n`);
          } else if (formatted.kind === "stopped") {
            out.write(`${palette.dim(`  ${formatted.text}`)}\n`);
          } else {
            out.write(`${palette.red("✗")} ${formatted.text}\n`);
          }
          if (formatted.debugNote) {
            out.write(`${palette.dim(`  ${formatted.debugNote}`)}\n`);
          }
          out.write("\n");
        }
      } catch (err) {
        spinner.stop();
        const friendly = formatFriendlyError(err);
        out.write(`\n${palette.red("✗")} ${friendly}\n`);
        if (debug) {
          const raw = err instanceof Error ? err.message : String(err);
          out.write(`${palette.dim(`  [debug] ${raw}`)}\n`);
        }
        out.write("\n");
      } finally {
        process.off("SIGINT", onSigintDuringRun);
      }
    };

    // Optional initial prompt passed via `pnpm start "Delhi se Jaipur trains search karo"`
    if (options.initialPrompt?.trim()) {
      out.write(`${palette.cyan("❯")} ${options.initialPrompt.trim()}\n`);
      await executeInstruction(options.initialPrompt.trim());
      if (!isTty) {
        return 0;
      }
    }

    if (!isTty) {
      out.write('Interactive mode requires a terminal, or pass a prompt: karta start "Delhi se Jaipur trains search karo"\n');
      return 0;
    }

    // Main conversational loop
    while (true) {
      const promptStr = `${palette.bold(palette.cyan("❯"))} `;
      const input = await readSingleLine(promptStr);
      if (input === null) {
        out.write(`${palette.dim("Goodbye!")}\n`);
        return 0;
      }

      const trimmed = input.trim();
      if (!trimmed) continue;

      const lower = trimmed.toLowerCase();
      if (lower === "/exit" || lower === "/quit" || lower === "exit" || lower === "quit") {
        out.write(`${palette.dim("Goodbye!")}\n`);
        return 0;
      }

      if (lower === "/help") {
        out.write(
          [
            "",
            `  ${palette.bold("Examples:")}`,
            `    • Delhi se Jaipur trains search karo`,
            `    • 20 December ko New Delhi se Jaipur 3A ki trains dekho`,
            `    • Fastest train ka schedule dikhao`,
            `    • Wikipedia par ISRO ke baare mein batao`,
            "",
            `  ${palette.bold("Commands:")}`,
            `    /new      Start with a fresh browser window`,
            `    /status   Show active models and current page`,
            `    /debug    Toggle technical details (${debug ? "currently ON" : "currently OFF"})`,
            `    /exit     Close browser and exit`,
            "",
          ].join("\n"),
        );
        continue;
      }

      if (lower === "/new" || lower === "/reset") {
        if (driver) {
          await driver.close().catch(() => undefined);
          driver = undefined;
        }
        chatHistory.length = 0;
        out.write(`${palette.dim("  Started a fresh session.")}\n\n`);
        continue;
      }

      if (lower === "/debug") {
        debug = !debug;
        out.write(`${palette.dim(`  Debug details ${debug ? "enabled" : "disabled"}.`)}\n\n`);
        continue;
      }

      if (lower === "/status") {
        let liveUrl = "none (browser not open)";
        if (driver) {
          try {
            liveUrl = (await driver.currentUrl()) || "about:blank";
          } catch {
            liveUrl = "closed";
          }
        }
        out.write(
          [
            "",
            `  Planner: ${plannerRes.effectiveSpec}`,
            `  Fast:    ${fastRes.effectiveSpec}`,
            `  Page:    ${liveUrl}`,
            "",
          ].join("\n"),
        );
        continue;
      }

      await executeInstruction(trimmed);
    }
  } catch (err) {
    spinner.stop();
    out.write(`\n${palette.red("✗")} ${formatFriendlyError(err)}\n\n`);
    return 0;
  } finally {
    spinner.stop();
    if (driver) {
      await driver.close().catch(() => undefined);
    }
    auditLog.close();
    llama.stopAll();
  }
}
