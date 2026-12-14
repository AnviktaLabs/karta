import { generateText, NoObjectGeneratedError, Output } from "ai";
import { z } from "zod";
import type { KartaBrain, RoleResolution } from "@anvikta-labs/karta-brain";

// ============================================================================
// Lightweight Intent Router for Interactive Karta Chat
//
// Decides BEFORE launching Edge whether a user turn should be:
//   1. "direct"  -> answered immediately (safe math, local fast model, or cloud text)
//                   with ZERO browser launch
//   2. "browser" -> handled by the Edge computer-use agent
// ============================================================================

export interface ChatHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

export interface SafeMathResult {
  expression: string;
  result: string;
}

export type ChatRouteKind = "direct" | "browser";

export type ChatRouteSource =
  | "math"
  | "fast_path"
  | "local_router"
  | "cloud_router"
  | "fallback";

export interface ChatRouteFastPath {
  route: ChatRouteKind;
  source: "math" | "fast_path";
  reason: string;
  directReply?: string;
  preferredDirectRole?: "fast" | "planner";
}

export interface ChatRouteResult {
  route: ChatRouteKind;
  source: ChatRouteSource;
  reason: string;
  /** Ready-to-print answer when resolved via safe math or inline by the router model. */
  directReply?: string;
  /** When `route === "direct"` and `directReply` is absent, which role should answer. */
  directRole?: "fast" | "planner";
  provider?: string;
  modelId?: string;
  durationMs: number;
}

export interface DirectAnswerResult {
  reply: string;
  role: "fast" | "planner";
  provider: string;
  modelId: string;
  isLocal: boolean;
  durationMs: number;
}

export const ChatRouteDecisionSchema = z.object({
  route: z.enum(["direct", "browser"]),
  reason: z.string().default("classified"),
  needs_stronger_model: z.boolean().default(false),
  direct_reply: z.string().optional(),
});
export type ChatRouteDecision = z.infer<typeof ChatRouteDecisionSchema>;

// ============================================================================
// 1. Safe Recursive-Descent Arithmetic Evaluator (0ms, zero eval, zero browser)
// ============================================================================

const DATE_LIKE_RE =
  /^\s*(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}[/-]\d{1,2}[/-]\d{1,2})\s*$/;

const MATH_PREFIX_RE =
  /^(?:what(?:'s|\s+is|\s+are)?|calculate|calc|compute|solve|evaluate|find|kitna\s+hota\s+hai|kitna\s+hai|kya\s+hoga)\s+/i;

const MATH_SUFFIX_RE =
  /(?:\s*=\s*\??|\s+(?:kitna\s+hota\s+hai|kitna\s+hai|kya\s+hota\s+hai|kya\s+hoga|hota\s+hai|equals?\s*\??))?\s*\??\s*$/i;

const PERCENT_OF_RE =
  /^([+-]?\d+(?:,\d{3})*(?:\.\d+)?)\s*%\s*of\s*([+-]?\d+(?:,\d{3})*(?:\.\d+)?)$/i;

type MathToken =
  | { kind: "num"; value: number }
  | { kind: "op"; value: "+" | "-" | "*" | "/" | "^" }
  | { kind: "lparen" }
  | { kind: "rparen" };

function tokenizeMathExpression(expr: string): MathToken[] | undefined {
  const tokens: MathToken[] = [];
  let i = 0;
  let hasOperator = false;

  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }
    if (ch === "*" && expr[i + 1] === "*") {
      tokens.push({ kind: "op", value: "^" });
      hasOperator = true;
      i += 2;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^") {
      tokens.push({ kind: "op", value: ch });
      hasOperator = true;
      i += 1;
      continue;
    }
    if (ch === "×") {
      tokens.push({ kind: "op", value: "*" });
      hasOperator = true;
      i += 1;
      continue;
    }
    if (ch === "÷") {
      tokens.push({ kind: "op", value: "/" });
      hasOperator = true;
      i += 1;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || ch === ".") {
      let numStr = "";
      let dotSeen = false;
      while (i < expr.length) {
        const c = expr[i]!;
        if (c >= "0" && c <= "9") {
          numStr += c;
          i += 1;
        } else if (c === "," && numStr.length > 0 && !dotSeen) {
          i += 1;
        } else if (c === "." && !dotSeen) {
          dotSeen = true;
          numStr += c;
          i += 1;
        } else {
          break;
        }
      }
      if (!numStr || numStr === ".") return undefined;
      const parsed = Number(numStr);
      if (!Number.isFinite(parsed)) return undefined;
      tokens.push({ kind: "num", value: parsed });
      continue;
    }
    return undefined;
  }

  // Require at least one operator so bare numbers (train numbers, PINs, years) are never treated as math.
  if (!hasOperator || tokens.length < 3) return undefined;
  return tokens;
}

function evaluateMathTokens(tokens: readonly MathToken[]): number | undefined {
  let pos = 0;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parseExpression = (): number | undefined => {
    let left = parseTerm();
    if (left === undefined) return undefined;
    while (true) {
      const tok = peek();
      if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
        consume();
        const right = parseTerm();
        if (right === undefined) return undefined;
        left = tok.value === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseTerm = (): number | undefined => {
    let left = parsePower();
    if (left === undefined) return undefined;
    while (true) {
      const tok = peek();
      if (tok?.kind === "op" && (tok.value === "*" || tok.value === "/")) {
        consume();
        const right = parsePower();
        if (right === undefined) return undefined;
        if (tok.value === "/") {
          if (right === 0) return undefined;
          left = left / right;
        } else {
          left = left * right;
        }
      } else {
        break;
      }
    }
    return left;
  };

  const parsePower = (): number | undefined => {
    const base = parseUnary();
    if (base === undefined) return undefined;
    const tok = peek();
    if (tok?.kind === "op" && tok.value === "^") {
      consume();
      const exp = parsePower();
      if (exp === undefined || Math.abs(exp) > 1000) return undefined;
      return Math.pow(base, exp);
    }
    return base;
  };

  const parseUnary = (): number | undefined => {
    const tok = peek();
    if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
      consume();
      const val = parseUnary();
      if (val === undefined) return undefined;
      return tok.value === "-" ? -val : val;
    }
    return parsePrimary();
  };

  const parsePrimary = (): number | undefined => {
    const tok = peek();
    if (!tok) return undefined;
    if (tok.kind === "num") {
      consume();
      return tok.value;
    }
    if (tok.kind === "lparen") {
      consume();
      const inner = parseExpression();
      if (inner === undefined) return undefined;
      if (peek()?.kind !== "rparen") return undefined;
      consume();
      return inner;
    }
    return undefined;
  };

  const value = parseExpression();
  if (value === undefined || pos !== tokens.length || !Number.isFinite(value)) {
    return undefined;
  }
  return value;
}

function formatMathNumber(value: number): string {
  if (Object.is(value, -0)) return "0";
  const normalized = Number(value.toPrecision(12));
  return String(normalized);
}

/**
 * Safely evaluates pure arithmetic expressions (e.g. `1+1`, `(455 * 4) + 120`, `15% of 2400`)
 * without `eval`, without LLM calls, and without launching a browser.
 */
export function tryEvaluateSafeMath(input: string): SafeMathResult | undefined {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 120) return undefined;

  let candidate = trimmed;
  let prev = "";
  while (candidate !== prev) {
    prev = candidate;
    candidate = candidate.replace(MATH_PREFIX_RE, "").trim();
  }
  candidate = candidate.replace(MATH_SUFFIX_RE, "").trim();
  if (!candidate || DATE_LIKE_RE.test(candidate)) return undefined;

  const pctMatch = candidate.match(PERCENT_OF_RE);
  if (pctMatch && pctMatch[1] && pctMatch[2]) {
    const pct = Number(pctMatch[1].replace(/,/g, ""));
    const base = Number(pctMatch[2].replace(/,/g, ""));
    if (!Number.isFinite(pct) || !Number.isFinite(base)) return undefined;
    const val = (pct / 100) * base;
    if (!Number.isFinite(val)) return undefined;
    return { expression: candidate, result: formatMathNumber(val) };
  }

  // Reject anything containing alphabetic characters after stripping known math wrappers
  if (/[a-zA-Z]/.test(candidate)) return undefined;

  // Reject standalone signed number like "-42" or "+10" (not an arithmetic calculation)
  if (/^[+-]?\d+(?:,\d{3})*(?:\.\d+)?$/.test(candidate)) return undefined;

  const tokens = tokenizeMathExpression(candidate);
  if (!tokens) return undefined;

  const evaluated = evaluateMathTokens(tokens);
  if (evaluated === undefined) return undefined;

  return {
    expression: candidate,
    result: formatMathNumber(evaluated),
  };
}

// ============================================================================
// 2. Deterministic Zero-Latency Fast-Path Router
// ============================================================================

const EXPLICIT_URL_RE = /https?:\/\/[^\s"'<>]+/i;

const KNOWN_BARE_DOMAIN_RE =
  /\b(?:www\.)?(?:irctc\.co\.in|amazon\.in|amazon\.com|flipkart\.com|wikipedia\.org|en\.wikipedia\.org|youtube\.com|github\.com|duckduckgo\.com|google\.com|makemytrip\.com|goibibo\.com|cleartrip\.com|zomato\.com|swiggy\.com|myntra\.com|bookmyshow\.com|ndtv\.com|timesofindia\.indiatimes\.com)(?:\/[^\s"'<>]*)?\b/i;

const NAMED_SITE_RE =
  /\b(irctc|wikipedia|wiki|amazon|flipkart|youtube|github|duckduckgo|makemytrip|goibibo|cleartrip|zomato|swiggy|myntra|bookmyshow)\b/i;

const DEFINITIONAL_QUESTION_RE =
  /^(?:what\s+is|what's|whats|who\s+(?:founded|created|made|owns|is\s+the\s+ceo\s+of)|explain|define|meaning\s+of|full\s+form\s+of)\b|(?:\bkya\s+(?:hai|hota\s+hai)\b|\bfull\s+form\b)/i;

const NON_DEFINITIONAL_LOOKUP_RE =
  /\b(price|cost|fare|rate|weather|mausam|score|schedule|availability|status|news|trains?|tickets?|flights?)\b/i;

const WEB_ACTION_VERB_RE =
  /\b(open|go\s+to|navigate\s+to|visit|browse|search|check|find|show|look\s+up|buy|order|book|watch|play|download|kholo|dekho|dikhao|dhoondho|par|pe|mein)\b/i;

const EXPLICIT_BROWSER_COMMAND_RE =
  /\b(?:(?:open|go\s+to|navigate\s+to|visit|browse|load)\s+(?:https?:\/\/|\S+\.[a-z]{2,}|wikipedia|wiki|amazon|flipkart|youtube|github|irctc|google|duckduckgo|the\s+website|that\s+site|this\s+link)|search\s+(?:online|the\s+web|on\s+google|on\s+duckduckgo|google|web)|web\s+search|look\s+up\s+online|google\s+karo)\b/i;

const IRCTC_TRAIN_INTENT_RE =
  /\b(irctc|trains?|railways?|shatabdi|rajdhani|vande\s*bharat|duronto|garib\s*rath|tejas|jan\s*shatabdi|tatkal|sleeper|chair\s*car|berth|quota|pnr|ndls|bct|hwh|csmt|train\s*schedule|train\s*chart|vacancy)\b/i;

const ACTIVE_PAGE_ACTION_RE =
  /\b(click|tap|scroll|refresh|reload|sort\s+by|filter\s+by|previous\s+day|next\s+day|modify\s+search|train\s+schedule|this\s+page|current\s+page|is\s+page|first\s+result|second\s+result|next\s+page|go\s+back|open\s+the\s+first|fare\s+refresh|check\s+availability)\b/i;

const LIVE_WEB_INFO_RE =
  /\b(?:today'?s?\s+(?:weather|gold\s+rate|silver\s+rate|petrol\s+price|diesel\s+price|news|score|match|temperature|aqi)|weather\s+in\b|aaj\s+ka\s+(?:mausam|gold\s+rate|taza\s+khabar|news|score|bhav)|live\s+(?:score|match|status|tracking|price|news|train)|latest\s+(?:news|score|price|release|update)|current\s+(?:weather|stock\s+price|share\s+price|gold\s+rate|bitcoin\s+price|usd\s+to\s+inr|exchange\s+rate)|flight\s+(?:from|tickets?|prices?))\b/i;

const SIMPLE_GREETING_OR_SMALLTALK_RE =
  /^(?:hi+|hello+|hey+|helo+|namaste|namaskar|good\s+(?:morning|afternoon|evening|night)|sup|yo|thanks?|thank\s+you|thx|dhanyawad|shukriya|ok|okay|cool|nice|great|awesome|who\s+are\s+you|what\s+are\s+you|what\s+can\s+you\s+do|tum\s+kaun\s+ho|aap\s+kaun\s+ho|kya\s+kar\s+sakte\s+ho|how\s+are\s+you|kaise\s+ho)[!?. ]*$/i;

/**
 * Deterministic 0ms fast-path for completely unambiguous prompts.
 * Returns `undefined` when the prompt should be classified by the local `fast` LLM router.
 */
export function classifyChatIntentFastPath(
  command: string,
  currentUrl?: string,
): ChatRouteFastPath | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  // 1. Pure arithmetic calculation -> instant exact answer, never opens browser
  const math = tryEvaluateSafeMath(trimmed);
  if (math) {
    return {
      route: "direct",
      source: "math",
      reason: "pure_math",
      directReply: `${math.expression} = ${math.result}`,
    };
  }

  // 2. Explicit URL or recognizable website domain -> always browser
  if (EXPLICIT_URL_RE.test(trimmed) || KNOWN_BARE_DOMAIN_RE.test(trimmed)) {
    return {
      route: "browser",
      source: "fast_path",
      reason: "explicit_url_or_domain",
    };
  }

  // 3. Explicit browser/web navigation commands -> always browser
  if (EXPLICIT_BROWSER_COMMAND_RE.test(trimmed)) {
    return {
      route: "browser",
      source: "fast_path",
      reason: "explicit_browser_command",
    };
  }

  // 4. Explicit page interaction when a browser tab is already open -> always browser
  if (currentUrl && currentUrl !== "about:blank" && ACTIVE_PAGE_ACTION_RE.test(trimmed)) {
    return {
      route: "browser",
      source: "fast_path",
      reason: "active_page_action",
    };
  }

  const isDefinitional =
    DEFINITIONAL_QUESTION_RE.test(trimmed) && !NON_DEFINITIONAL_LOOKUP_RE.test(trimmed);

  // 5. Named website + action/lookup intent (but NOT "what is GitHub?" / "who founded Amazon?")
  if (NAMED_SITE_RE.test(trimmed) && !isDefinitional && WEB_ACTION_VERB_RE.test(trimmed)) {
    return {
      route: "browser",
      source: "fast_path",
      reason: "named_site_lookup",
    };
  }

  // 6. IRCTC / Indian Railways search intent (skip pure definitions like "what is tatkal?")
  if (IRCTC_TRAIN_INTENT_RE.test(trimmed) && !isDefinitional) {
    return {
      route: "browser",
      source: "fast_path",
      reason: "irctc_train_intent",
    };
  }

  // 7. Clearly live/real-time web info (weather today, live scores, gold rate today, latest news)
  if (LIVE_WEB_INFO_RE.test(trimmed)) {
    return {
      route: "browser",
      source: "fast_path",
      reason: "live_web_info",
    };
  }

  // 8. Pure short greetings / small talk / identity -> direct via local fast model
  if (SIMPLE_GREETING_OR_SMALLTALK_RE.test(trimmed)) {
    return {
      route: "direct",
      source: "fast_path",
      reason: "greeting_or_smalltalk",
      preferredDirectRole: "fast",
    };
  }

  return undefined;
}

// ============================================================================
// 3. Local Fast-Model Intent Router + Direct Responder
// ============================================================================

const ESTIMATED_CLOUD_INR_PER_MILLION_TOKENS = 35;

function estimateCloudInr(isLocal: boolean, inputTokens: number, outputTokens: number): number {
  if (isLocal) return 0;
  return ((inputTokens + outputTokens) / 1_000_000) * ESTIMATED_CLOUD_INR_PER_MILLION_TOKENS;
}

function stripThinkingAndFences(rawText: string): string {
  let cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    cleaned = fenced[1].trim();
  }
  return cleaned;
}

function extractFirstJsonObject(rawText: string): unknown {
  const cleaned = stripThinkingAndFences(rawText);
  try {
    return JSON.parse(cleaned);
  } catch {
    // Walk for the first balanced JSON object.
  }

  const start = cleaned.indexOf("{");
  if (start === -1) {
    throw new Error(`No JSON object found in router output: ${cleaned.slice(0, 120)}`);
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(cleaned.slice(start, i + 1));
      }
    }
  }
  throw new Error(`Unterminated JSON object in router output: ${cleaned.slice(0, 120)}`);
}

export function parseChatRouteDecisionResilient(rawText: string): ChatRouteDecision {
  const parsed = extractFirstJsonObject(rawText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Router output must be a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  const rawRoute = String(obj.route ?? obj.action ?? obj.mode ?? "direct")
    .trim()
    .toLowerCase();
  const route: ChatRouteKind =
    rawRoute === "browser" || rawRoute === "web" || rawRoute === "search" ? "browser" : "direct";
  const reason =
    typeof obj.reason === "string" && obj.reason.trim() ? obj.reason.trim() : "classified";
  const needsStronger = Boolean(obj.needs_stronger_model ?? obj.use_planner ?? obj.complex);
  const rawReply =
    typeof obj.direct_reply === "string"
      ? obj.direct_reply.trim()
      : typeof obj.reply === "string"
        ? obj.reply.trim()
        : typeof obj.answer === "string"
          ? obj.answer.trim()
          : undefined;

  return ChatRouteDecisionSchema.parse({
    route,
    reason,
    needs_stronger_model: needsStronger,
    ...(rawReply ? { direct_reply: rawReply } : {}),
  });
}

function isObjectOrSchemaError(err: unknown): boolean {
  if (NoObjectGeneratedError.isInstance(err)) return true;
  if (err instanceof z.ZodError || err instanceof SyntaxError) return true;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("no object generated") ||
      msg.includes("could not parse") ||
      msg.includes("json") ||
      msg.includes("schema") ||
      msg.includes("structured output")
    );
  }
  return false;
}

function buildRouterSystemPrompt(todayIso: string, currentUrl?: string): string {
  const pageState =
    currentUrl && currentUrl !== "about:blank"
      ? currentUrl
      : "(closed — no browser open)";

  return [
    "You are Karta's lightweight intent router. Decide whether the user's message can be answered directly WITHOUT a browser (route='direct') OR genuinely needs a web browser (route='browser').",
    `Today's date: ${todayIso}`,
    `Current browser page: ${pageState}`,
    "",
    "Choose route='direct' when:",
    "- Math, arithmetic, unit conversions, logic, or puzzles",
    "- Greetings, small talk, or questions about Karta",
    "- General/static knowledge, definitions, history, science, explanations, brainstorming, or advice",
    "- Writing, grammar, translation, summarizing text pasted by the user, or coding/debugging",
    "- Conversational follow-ups to previous direct chat answers that do NOT need a live webpage",
    "",
    "Choose route='browser' ONLY when:",
    "- Opening, navigating, or interacting with a website (IRCTC, Amazon, Flipkart, Wikipedia, YouTube, GitHub, etc.)",
    "- Live, current, or real-time info (today's weather, live scores, stock/gold/product prices, train schedules/availability, latest news or current events)",
    "- Follow-up questions specifically about the currently open browser page (when Current browser page is open)",
    "",
    "When route='direct':",
    "- For simple/short questions (greetings, quick facts, conversions, simple definitions), set needs_stronger_model=false and give a concise, accurate answer in direct_reply (match user's language: English or Hinglish).",
    "- For coding, complex/multi-step reasoning, long explanations, or nuanced writing where a frontier model will be more accurate, set needs_stronger_model=true and omit direct_reply.",
    "",
    'Return ONE strict JSON object: {"route":"direct"|"browser","reason":"short_reason","needs_stronger_model":false|true,"direct_reply":"optional"}',
    'Example 1: User "capital of france" -> {"route":"direct","reason":"static_fact","needs_stronger_model":false,"direct_reply":"The capital of France is Paris."}',
    'Example 2: User "write a python script to merge CSV files" -> {"route":"direct","reason":"coding","needs_stronger_model":true}',
    'Example 3: User "check iPhone 16 price in India" -> {"route":"browser","reason":"live_price","needs_stronger_model":false}',
    'Example 4 (browser open on train results): User "which one is fastest?" -> {"route":"browser","reason":"open_page_followup","needs_stronger_model":false}',
  ].join("\n");
}

function formatRecentHistory(history: readonly ChatHistoryMessage[], maxItems = 4): string {
  const recent = history.slice(-maxItems);
  if (recent.length === 0) return "";
  return [
    "Recent conversation:",
    ...recent.map((m) => {
      const snippet = m.content.replace(/\s+/g, " ").trim().slice(0, 180);
      return `  ${m.role === "user" ? "User" : "Assistant"}: ${snippet}`;
    }),
  ].join("\n");
}

export interface RouteChatTurnOptions {
  command: string;
  brain: KartaBrain;
  currentUrl?: string;
  history?: readonly ChatHistoryMessage[];
  abortSignal?: AbortSignal;
}

/**
 * Routes a chat turn BEFORE touching the browser:
 *   1. Deterministic 0ms fast-path (safe math, explicit URLs/sites/IRCTC/live queries/greetings)
 *   2. Local `fast` model classification (`local:lfm3-1.7b-q8` when configured)
 */
export async function routeChatTurn(options: RouteChatTurnOptions): Promise<ChatRouteResult> {
  const startedAt = Date.now();
  const trimmed = options.command.trim();

  // Stage 1: Zero-latency deterministic fast-path
  const fast = classifyChatIntentFastPath(trimmed, options.currentUrl);
  if (fast) {
    return {
      route: fast.route,
      source: fast.source,
      reason: fast.reason,
      directReply: fast.directReply,
      directRole: fast.preferredDirectRole,
      durationMs: Date.now() - startedAt,
    };
  }

  // Stage 2: Local `fast` model intent router (runs on already-warm LFM3-1.7B-Q8)
  let resolution: RoleResolution;
  try {
    resolution = options.brain.resolveRole("fast", { disableThinking: true });
  } catch {
    return {
      route: options.currentUrl ? "browser" : "direct",
      source: "fallback",
      reason: "router_role_unavailable",
      directRole: "planner",
      durationMs: Date.now() - startedAt,
    };
  }

  if (resolution.mode !== "model" || !resolution.model) {
    return {
      route: options.currentUrl ? "browser" : "direct",
      source: "fallback",
      reason: "router_model_missing",
      directRole: "planner",
      durationMs: Date.now() - startedAt,
    };
  }

  options.brain.usage.assertWithinBudget(resolution.isLocal);

  const todayIso = new Date().toISOString().slice(0, 10);
  const systemPrompt = buildRouterSystemPrompt(todayIso, options.currentUrl);
  const historyBlock = formatRecentHistory(options.history ?? []);
  const userPrompt = historyBlock
    ? `${historyBlock}\n\nUser message: ${trimmed}`
    : `User message: ${trimmed}`;

  const maxOutputTokens = resolution.isLocal ? 256 : 512;
  let decision: ChatRouteDecision;
  let inputTokens = 0;
  let outputTokens = 0;

  try {
    const response = await generateText({
      model: resolution.model,
      output: Output.object({ schema: ChatRouteDecisionSchema }),
      system: systemPrompt,
      prompt: userPrompt,
      temperature: 0,
      maxOutputTokens,
      abortSignal: options.abortSignal,
    });
    decision = response.output;
    inputTokens = response.usage?.inputTokens ?? 0;
    outputTokens = response.usage?.outputTokens ?? 0;
  } catch (err) {
    if (options.abortSignal?.aborted) {
      throw err;
    }
    if (!isObjectOrSchemaError(err)) {
      // Transient local router error: default to direct answer via planner when no browser is open,
      // or browser if a page is currently open.
      return {
        route: options.currentUrl ? "browser" : "direct",
        source: "fallback",
        reason: "router_error_fallback",
        directRole: "planner",
        durationMs: Date.now() - startedAt,
      };
    }

    const rawErrText =
      err && typeof err === "object" && "text" in err && typeof (err as { text?: unknown }).text === "string"
        ? (err as { text: string }).text
        : undefined;
    let parsedFromError: ChatRouteDecision | undefined;
    if (rawErrText) {
      try {
        parsedFromError = parseChatRouteDecisionResilient(rawErrText);
      } catch {
        // Retry with plain JSON instruction below.
      }
    }

    if (parsedFromError) {
      decision = parsedFromError;
    } else {
      try {
        const retry = await generateText({
          model: resolution.model,
          system: `${systemPrompt}\nRespond with valid JSON ONLY, no markdown fences.`,
          prompt: userPrompt,
          temperature: 0,
          maxOutputTokens,
          abortSignal: options.abortSignal,
        });
        inputTokens += retry.usage?.inputTokens ?? 0;
        outputTokens += retry.usage?.outputTokens ?? 0;
        decision = parseChatRouteDecisionResilient(retry.text);
      } catch {
        return {
          route: options.currentUrl ? "browser" : "direct",
          source: "fallback",
          reason: "router_parse_fallback",
          directRole: "planner",
          durationMs: Date.now() - startedAt,
        };
      }
    }
  }

  const estimatedInr = estimateCloudInr(resolution.isLocal, inputTokens, outputTokens);
  options.brain.usage.record({
    role: "fast",
    provider: resolution.provider,
    modelId: resolution.modelId,
    inputTokens,
    outputTokens,
    estimatedInr,
  });

  const inlineReply =
    decision.route === "direct" && !decision.needs_stronger_model && decision.direct_reply?.trim()
      ? decision.direct_reply.trim()
      : undefined;

  return {
    route: decision.route,
    source: resolution.isLocal ? "local_router" : "cloud_router",
    reason: decision.reason,
    directReply: inlineReply,
    directRole: decision.route === "direct" ? (decision.needs_stronger_model ? "planner" : "fast") : undefined,
    provider: resolution.provider,
    modelId: resolution.modelId,
    durationMs: Date.now() - startedAt,
  };
}

export interface AnswerDirectlyOptions {
  command: string;
  brain: KartaBrain;
  role?: "fast" | "planner";
  history?: readonly ChatHistoryMessage[];
  abortSignal?: AbortSignal;
}

/**
 * Generates a direct conversational answer WITHOUT launching or touching the browser.
 */
export async function answerDirectly(options: AnswerDirectlyOptions): Promise<DirectAnswerResult> {
  const startedAt = Date.now();
  const preferredRole = options.role ?? "planner";

  let activeRole: "fast" | "planner" = preferredRole;
  let resolution = options.brain.resolveRole(activeRole, {
    disableThinking: activeRole === "fast",
  });
  if (resolution.mode !== "model" || !resolution.model) {
    activeRole = activeRole === "planner" ? "fast" : "planner";
    resolution = options.brain.resolveRole(activeRole, {
      disableThinking: activeRole === "fast",
    });
  }
  if (resolution.mode !== "model" || !resolution.model) {
    throw new Error(`No executable model available for direct answer (${preferredRole}).`);
  }

  options.brain.usage.assertWithinBudget(resolution.isLocal);

  const todayIso = new Date().toISOString().slice(0, 10);
  const systemPrompt = [
    "You are Karta, a concise, helpful assistant for English & Hinglish users.",
    `Today's date: ${todayIso}.`,
    "Answer the user directly and accurately in plain text (no JSON wrappers).",
    "Match the user's language (English or Hinglish) and keep answers clear and to the point.",
    "You can also browse websites (like IRCTC, Wikipedia, Amazon, web search) whenever the user asks for live web tasks.",
  ].join("\n");

  const messages = [
    ...(options.history ?? []).slice(-6).map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    })),
    { role: "user" as const, content: options.command.trim() },
  ];

  const response = await generateText({
    model: resolution.model,
    system: systemPrompt,
    messages,
    temperature: 0.2,
    maxOutputTokens: resolution.isLocal ? 512 : 4096,
    abortSignal: options.abortSignal,
  });

  const reply = response.text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim() || "Done.";
  const inputTokens = response.usage?.inputTokens ?? 0;
  const outputTokens = response.usage?.outputTokens ?? 0;
  const estimatedInr = estimateCloudInr(resolution.isLocal, inputTokens, outputTokens);

  options.brain.usage.record({
    role: activeRole,
    provider: resolution.provider,
    modelId: resolution.modelId,
    inputTokens,
    outputTokens,
    estimatedInr,
  });

  return {
    reply,
    role: activeRole,
    provider: resolution.provider,
    modelId: resolution.modelId,
    isLocal: resolution.isLocal,
    durationMs: Date.now() - startedAt,
  };
}
