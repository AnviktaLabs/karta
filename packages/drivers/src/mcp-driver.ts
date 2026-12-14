import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import type { Readable, Writable } from "node:stream";
import {
  ApprovalRequestSchema,
  ApprovalResponseSchema,
  DEFAULT_READ_ONLY_MCP_ALLOWLIST,
  MCP_PROTOCOL_VERSION,
  McpInitializeResultSchema,
  McpJsonRpcResponseSchema,
  McpReadOnlyAllowlistEntrySchema,
  McpServerConfigSchema,
  McpToolCallRequestSchema,
  McpToolCallResultSchema,
  McpToolDefinitionSchema,
  VaultEntryMetaSchema,
  VaultSecretResolutionResultSchema,
  extractVaultTokenKeys,
  formatVaultTargetBinding,
  isStrictLoopbackHostname,
  parseVaultTargetBinding,
  type ApprovalHandler,
  type ApprovalRequest,
  type ApprovalResponse,
  type McpContentBlock,
  type McpInitializeResult,
  type McpJsonRpcId,
  type McpJsonRpcResponse,
  type McpSandboxMode,
  type McpServerConfig,
  type McpServerConfigInput,
  type McpToolCallRequest,
  type McpToolCallRequestInput,
  type McpToolCallResult,
  type McpToolDefinition,
  type SafetyTier,
  type TaskEnvelope,
  type VaultEntryMeta,
  type VaultResolver,
  type VaultSecretResolutionResult,
  type VaultTargetBinding,
} from "@anvikta-labs/karta-shared";
import {
  redactTextWithSecrets,
  type ActiveDomSecrets,
} from "./dom-observer.js";
import {
  NativeJobObject,
  NativeRedactor,
  isNativeAddonAvailable,
  terminateProcessByPid,
  waitForProcessExit,
} from "./native-addon.js";

// ============================================================================
// Constants & Safety Tier Ranking (§5.2, §5.3, §5.4)
// ============================================================================

const SAFETY_TIER_RANK: Readonly<Record<SafetyTier, number>> = Object.freeze({
  T0: 0,
  T1: 1,
  T2: 2,
  T3: 3,
});

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VAULT_TEMPLATE_RE = /\{\{\s*vault:([a-zA-Z0-9_.-]+)\s*\}\}/g;
const MAX_STDIO_LINE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 8_192;

/**
 * Tools or explicit identity/financial arguments that MUST escalate to T3
 * (UI or Telegram confirmation; never voice-only per §5.4).
 */
const T3_MCP_TOOL_PATTERN =
  /(?:^|[:_\-.\s/])(aadhaar|aadhar|adhar|pan(?:cr|_?card|_?number|_?verify)?|ekyc|kyc|pull[_-]?certificate|certificate[_-]?pull|digilocker[_-]?pull|payment|pay[_-]?now|upi|bank[_-]?transfer|wire[_-]?transfer|fund[_-]?transfer|credit[_-]?card|debit[_-]?card|change[_-]?password|reset[_-]?password|mpin|passport|voter[_-]?id)(?:$|[:_\-.\s/])/i;

const T3_ARG_KEY_PATTERN =
  /^(aadhaar|aadhar|pan|pan_?no|pan_?number|upi|upi_?id|card_?number|cvv|password|mpin|bank_?account)$/i;

const T3_DOC_TYPE_VALUE_PATTERN =
  /^(adhar|aadhaar|aadhar|pancr|pan|pan_?card|ekyc|kyc|passport|voter|itr|bank_?statement|payment)$/i;

const SAFE_STDIO_BASE_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "NODE_ENV",
  "TZ",
  "LANG",
]);

function tierRank(tier: SafetyTier): number {
  return SAFETY_TIER_RANK[tier];
}

// ============================================================================
// Untrusted-Content Firewall & Secret Redaction (§5.2, §5.3)
// ============================================================================

function escapeXmlAttr(value: string): string {
  return value
    .replace(/\u0000/g, "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Escapes any nested `<untrusted_mcp_output>` / `</untrusted_mcp_output>` (and
 * `<untrusted_page_content>`) delimiters so malicious MCP server output can
 * never break out of Karta's untrusted-content firewall (§5.3).
 */
export function escapeUntrustedMcpTags(text: string): string {
  if (!text) return "";
  return text
    .replace(/\u0000/g, "")
    .replace(/<(\s*\/?\s*untrusted_mcp_output\b[^>]*)>/gi, "&lt;$1&gt;")
    .replace(/<(\s*\/?\s*untrusted_mcp_output\b)/gi, "&lt;$1")
    .replace(/<(\s*\/?\s*untrusted_page_content\b[^>]*)>/gi, "&lt;$1&gt;")
    .replace(/<(\s*\/?\s*untrusted_page_content\b)/gi, "&lt;$1");
}

/**
 * Wraps already-redacted MCP tool output in Karta's canonical untrusted-data
 * delimiter with all nested closing tags escaped.
 */
export function wrapUntrustedMcpOutput(
  server: string,
  tool: string,
  redactedPayload: string,
): string {
  const safeServer = escapeXmlAttr(server.trim() || "unknown");
  const safeTool = escapeXmlAttr(tool.trim() || "unknown");
  const escapedBody = escapeUntrustedMcpTags(redactedPayload);
  return `<untrusted_mcp_output server="${safeServer}" tool="${safeTool}">\n${escapedBody}\n</untrusted_mcp_output>`;
}

export interface McpRedactionOptions {
  activeSecrets?: ActiveDomSecrets;
  activeVaultSecrets?:
    | ReadonlyMap<string, string>
    | Readonly<Record<string, string>>;
  nativeRedactor?: NativeRedactor | null;
}

function collectKeyedSecretRecord(
  activeSecrets?: ActiveDomSecrets,
  activeVaultSecrets?:
    | ReadonlyMap<string, string>
    | Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const addKeyed = (entries: Iterable<[string, unknown]>, overwrite: boolean) => {
    for (const [key, value] of entries) {
      if (!key || typeof value !== "string" || value.trim().length < 3) continue;
      if (overwrite || !(key in out)) {
        out[key] = value;
      }
    }
  };

  if (activeVaultSecrets instanceof Map) {
    addKeyed(activeVaultSecrets.entries(), true);
  } else if (activeVaultSecrets) {
    addKeyed(Object.entries(activeVaultSecrets), true);
  }

  if (!activeSecrets) return out;

  if (Array.isArray(activeSecrets)) {
    let idx = 0;
    for (const value of activeSecrets) {
      if (typeof value !== "string" || value.trim().length < 3) continue;
      if (!Object.values(out).includes(value)) {
        out[`redacted_${idx}`] = value;
        idx += 1;
      }
    }
    return out;
  }

  if (activeSecrets instanceof Map) {
    addKeyed(activeSecrets.entries(), false);
  } else {
    addKeyed(Object.entries(activeSecrets), false);
  }
  return out;
}

/**
 * Scrubs active Vault secrets and sandbox credentials from MCP text output
 * using Rust `NativeRedactor` (when available) + Karta's TypeScript variant
 * redactor (exact, normalized, URL/form-encoded, JSON-escaped, and `{{vault:...}}`).
 */
export function redactMcpText(
  input: string,
  options: McpRedactionOptions = {},
): { text: string; redactedCount: number } {
  if (!input) {
    return { text: input, redactedCount: 0 };
  }

  let current = input;
  let totalCount = 0;

  const secretRecord = collectKeyedSecretRecord(
    options.activeSecrets,
    options.activeVaultSecrets,
  );
  if (Object.keys(secretRecord).length > 0 && options.nativeRedactor !== null) {
    try {
      const redactor =
        options.nativeRedactor ??
        (isNativeAddonAvailable() ? new NativeRedactor() : null);
      if (redactor) {
        // Rename anonymous synthetic keys to "redacted" so output matches `[vault:redacted]`.
        const pairs = Object.entries(secretRecord).map(([key, value]) => ({
          key: key.startsWith("redacted_") ? "redacted" : key,
          value,
        }));
        const nativeRes = redactor.redactText(current, pairs);
        current = nativeRes.text;
        totalCount += nativeRes.redactedCount;
      }
    } catch {
      // Fall through to TypeScript redactor so redaction never fails open.
    }
  }

  const tsRes = redactTextWithSecrets(
    current,
    options.activeSecrets,
    options.activeVaultSecrets,
  );
  current = tsRes.text;
  totalCount += tsRes.count;

  return { text: current, redactedCount: totalCount };
}

function redactUnknownDeep(
  value: unknown,
  options: McpRedactionOptions,
  depth = 0,
): { value: unknown; redactedCount: number } {
  if (depth > 32) {
    return { value: "[TRUNCATED_DEPTH]", redactedCount: 0 };
  }
  if (typeof value === "string") {
    const res = redactMcpText(value, options);
    return { value: res.text, redactedCount: res.redactedCount };
  }
  if (Array.isArray(value)) {
    let total = 0;
    const out = value.map((item) => {
      const r = redactUnknownDeep(item, options, depth + 1);
      total += r.redactedCount;
      return r.value;
    });
    return { value: out, redactedCount: total };
  }
  if (value && typeof value === "object") {
    let total = 0;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        continue;
      }
      const keyRes = redactMcpText(k, options);
      total += keyRes.redactedCount;
      const valRes = redactUnknownDeep(v, options, depth + 1);
      total += valRes.redactedCount;
      out[keyRes.text] = valRes.value;
    }
    return { value: out, redactedCount: total };
  }
  return { value, redactedCount: 0 };
}

// ============================================================================
// Vault Domain-Binding Helpers & In-Memory Domain-Bound Vault (§5.2)
// ============================================================================

function normalizeDomainTarget(rawTarget: string): {
  kind: "app" | "host";
  value: string;
  hostWithPort?: string;
  protocol?: string;
} | null {
  const trimmed = rawTarget.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) {
    return null;
  }
  if (/^app:/i.test(trimmed)) {
    const appName = trimmed.slice(4).trim().toLowerCase();
    return appName ? { kind: "app", value: appName } : null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
      if (!host) return null;
      const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
      return {
        kind: "host",
        value: host,
        hostWithPort: `${host}:${port}`,
        protocol: parsed.protocol.toLowerCase(),
      };
    } catch {
      return null;
    }
  }
  const lower = trimmed.toLowerCase().replace(/\.$/, "");
  if (lower.includes("/") || lower.includes("*")) {
    return null;
  }
  const firstColon = lower.indexOf(":");
  const lastColon = lower.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    const host = lower.slice(0, firstColon);
    const port = lower.slice(firstColon + 1);
    if (!host || !/^\d+$/.test(port)) return null;
    return { kind: "host", value: host, hostWithPort: `${host}:${port}` };
  }
  return { kind: "host", value: lower.replace(/^\[|\]$/g, "") };
}

/**
 * Strictly matches a Vault target allowlist binding (domain, origin, or `app:`)
 * against a target host/URL/app. Refuses wildcards like `*`, `*.*`, or `*.com`.
 */
export function matchesVaultTargetBinding(
  bindingRaw: string,
  targetRaw: string,
): boolean {
  const binding = bindingRaw.trim();
  if (!binding || CONTROL_CHAR_RE.test(binding) || /\s/.test(binding)) {
    return false;
  }
  const target = normalizeDomainTarget(targetRaw);
  if (!target) return false;

  if (/^app:/i.test(binding)) {
    const appBinding = binding.slice(4).trim().toLowerCase();
    return Boolean(appBinding) && target.kind === "app" && target.value === appBinding;
  }
  if (target.kind !== "host") return false;

  if (/^https?:\/\//i.test(binding)) {
    try {
      const parsed = new URL(binding);
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
      const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
      if (target.protocol && target.protocol !== parsed.protocol.toLowerCase()) {
        return false;
      }
      if (target.hostWithPort) {
        return target.hostWithPort === `${host}:${port}`;
      }
      return target.value === host && !parsed.port;
    } catch {
      return false;
    }
  }

  const lower = binding.toLowerCase().replace(/\.$/, "");
  if (lower === "*" || lower === "*.*") return false;

  if (lower.startsWith("*.")) {
    const base = lower.slice(2);
    const labels = base.split(".").filter(Boolean);
    if (labels.length < 2 || base.includes("*")) {
      return false;
    }
    return target.value === base || target.value.endsWith(`.${base}`);
  }

  if (lower.includes("*")) return false;

  const firstColon = lower.indexOf(":");
  const lastColon = lower.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    return target.hostWithPort === lower;
  }

  return target.value === lower.replace(/^\[|\]$/g, "");
}

/**
 * In-memory domain-bound implementation of `VaultResolver` enforcing the exact
 * same domain/origin/app binding rules as `NativeVault` without writing to
 * Windows Credential Manager or `%APPDATA%\Karta` (ideal for tests and offline demos).
 */
export class DomainBoundMemoryVault implements VaultResolver {
  readonly namespace: string;
  private readonly secrets = new Map<
    string,
    { value: string; allowedTargets: string[]; createdAt: string; updatedAt: string }
  >();

  constructor(namespace = "karta/memory-vault/") {
    this.namespace = namespace;
  }

  setSecret(
    key: string,
    value: string,
    allowedTargets: readonly (string | VaultTargetBinding)[],
  ): void {
    const cleanKey = key.trim();
    if (!cleanKey) {
      throw new Error("Vault secret key must not be empty.");
    }
    if (!value) {
      throw new Error(`Vault secret value for "${cleanKey}" must not be empty.`);
    }
    const targets = allowedTargets
      .map((t) => formatVaultTargetBinding(t))
      .filter((t) => t.length > 0);
    if (targets.length === 0) {
      throw new Error(
        `Vault secret "${cleanKey}" requires at least one allowed domain/origin/app binding.`,
      );
    }
    for (const target of targets) {
      const normalized = target.trim().toLowerCase();
      if (normalized === "*" || normalized === "*.*") {
        throw new Error(`Unsafe wildcard Vault target binding "${target}".`);
      }
      if (normalized.startsWith("*.")) {
        const base = normalized.slice(2);
        if (base.split(".").filter(Boolean).length < 2 || base.includes("*")) {
          throw new Error(`Unsafe wildcard Vault target binding "${target}".`);
        }
      }
    }
    const now = new Date().toISOString();
    const existing = this.secrets.get(cleanKey);
    this.secrets.set(cleanKey, {
      value,
      allowedTargets: targets,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  deleteSecret(key: string): boolean {
    return this.secrets.delete(key.trim());
  }

  hasKey(key: string): boolean {
    return this.secrets.has(key.trim());
  }

  listEntries(): VaultEntryMeta[] {
    const entries: VaultEntryMeta[] = [];
    for (const [key, row] of this.secrets.entries()) {
      const bindings: VaultTargetBinding[] = [];
      for (const rawTarget of row.allowedTargets) {
        try {
          bindings.push(parseVaultTargetBinding(rawTarget));
        } catch {
          // Keep raw allowedTargets intact.
        }
      }
      entries.push(
        VaultEntryMetaSchema.parse({
          key,
          kind: "secret",
          allowedTargets: [...row.allowedTargets],
          bindings,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          namespace: this.namespace,
        }),
      );
    }
    return entries;
  }

  resolveForTarget(key: string, target: string): VaultSecretResolutionResult {
    const cleanKey = key.trim();
    const cleanTarget = target.trim();
    if (!cleanKey || !cleanTarget || !normalizeDomainTarget(cleanTarget)) {
      return VaultSecretResolutionResultSchema.parse({
        allowed: false,
        key: cleanKey || "unknown",
        target: cleanTarget || "unknown",
        reason: "invalid_target",
        error: `Invalid Vault key or target domain "${target}".`,
      });
    }

    const row = this.secrets.get(cleanKey);
    if (!row) {
      return VaultSecretResolutionResultSchema.parse({
        allowed: false,
        key: cleanKey,
        target: cleanTarget,
        reason: "not_found",
        error: `Vault key "${cleanKey}" was not found.`,
      });
    }

    const matchedBinding = row.allowedTargets.find((binding) =>
      matchesVaultTargetBinding(binding, cleanTarget),
    );
    if (!matchedBinding) {
      return VaultSecretResolutionResultSchema.parse({
        allowed: false,
        key: cleanKey,
        target: cleanTarget,
        reason: "target_not_allowed",
        error: `Vault key "${cleanKey}" is not bound to target domain "${cleanTarget}".`,
      });
    }

    return VaultSecretResolutionResultSchema.parse({
      allowed: true,
      key: cleanKey,
      target: cleanTarget,
      value: row.value,
      matchedBinding,
    });
  }

  clear(): void {
    this.secrets.clear();
  }
}

/**
 * Resolves a single Vault secret strictly bound to `targetDomain` (§5.2).
 * Normalizes bare web domains to `https://<domain>` (or `http://<host>` for loopback)
 * so Rust `NativeVault` runtime-target checks and `DomainBoundMemoryVault` behave identically.
 */
export async function resolveVaultSecretForDomain(
  vaultResolver: VaultResolver | undefined,
  key: string,
  targetDomain: string,
): Promise<VaultSecretResolutionResult> {
  const cleanKey = key.trim();
  const cleanDomain = targetDomain.trim();
  const parsedTarget = normalizeDomainTarget(cleanDomain);
  if (!cleanKey || !cleanDomain || !parsedTarget) {
    return VaultSecretResolutionResultSchema.parse({
      allowed: false,
      key: cleanKey || "unknown",
      target: cleanDomain || "unknown",
      reason: "invalid_target",
      error: `Invalid Vault key or target domain "${targetDomain}".`,
    });
  }
  if (!vaultResolver) {
    return VaultSecretResolutionResultSchema.parse({
      allowed: false,
      key: cleanKey,
      target: cleanDomain,
      reason: "vault_unavailable",
      error: `VaultResolver is required to resolve domain-bound key "${cleanKey}" for "${cleanDomain}".`,
    });
  }

  let runtimeTarget = cleanDomain;
  if (parsedTarget.kind === "host" && !/^https?:\/\//i.test(cleanDomain)) {
    const scheme = isStrictLoopbackHostname(parsedTarget.value) ? "http" : "https";
    runtimeTarget = `${scheme}://${cleanDomain}`;
  }

  const raw = await vaultResolver.resolveForTarget(cleanKey, runtimeTarget);
  return VaultSecretResolutionResultSchema.parse(raw);
}

// ============================================================================
// Deterministic MCP Safety Tier Classification (§5.3)
// ============================================================================

function buildStrictAllowlistSet(
  allowlist?: ReadonlySet<string> | readonly string[],
): Set<string> {
  const source = allowlist ?? DEFAULT_READ_ONLY_MCP_ALLOWLIST;
  const normalized = new Set<string>();
  for (const raw of source) {
    const trimmed = String(raw).trim();
    if (McpReadOnlyAllowlistEntrySchema.safeParse(trimmed).success) {
      normalized.add(trimmed);
    }
  }
  return normalized;
}

function valueIndicatesT3IdentityOrFinance(
  value: unknown,
  depth = 0,
): boolean {
  if (!value || typeof value !== "object" || depth > 12) return false;

  if (Array.isArray(value)) {
    for (const item of value) {
      if (valueIndicatesT3IdentityOrFinance(item, depth + 1)) {
        return true;
      }
    }
    return false;
  }

  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (T3_ARG_KEY_PATTERN.test(key)) {
      if (Array.isArray(rawVal)) {
        if (rawVal.some((v) => v !== undefined && v !== null && String(v).trim().length > 0)) {
          return true;
        }
      } else if (rawVal !== undefined && rawVal !== null && String(rawVal).trim().length > 0) {
        return true;
      }
    }
    if (/^(doc_?types?|document_?types?|cert_?types?|credential_?types?)$/i.test(key)) {
      if (typeof rawVal === "string" && T3_DOC_TYPE_VALUE_PATTERN.test(rawVal.trim())) {
        return true;
      }
      if (
        Array.isArray(rawVal) &&
        rawVal.some(
          (item) =>
            typeof item === "string" && T3_DOC_TYPE_VALUE_PATTERN.test(item.trim()),
        )
      ) {
        return true;
      }
    }
    if (rawVal && typeof rawVal === "object") {
      if (valueIndicatesT3IdentityOrFinance(rawVal, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function argsIndicateT3IdentityOrFinance(
  args: Record<string, unknown> | undefined,
  depth = 0,
): boolean {
  return valueIndicatesT3IdentityOrFinance(args, depth);
}

/**
 * Deterministic, code-enforced safety tier classifier for MCP tools (§5.3):
 * - Financial / identity tools & pulls (Aadhaar/PAN/payment/DigiLocker certificate pull) -> `T3`.
 * - ONLY exact `"server:tool"` matches on `readOnlyAllowlist` (with valid format) -> `T0`.
 * - Every unknown, non-allowlisted, or write MCP tool -> `T2`.
 * - NEVER trusts server-reported `readOnlyHint` or LLM suggestions.
 */
export function classifyMcpToolTier(
  server: string,
  tool: string,
  args?: Record<string, unknown>,
  options?: {
    readOnlyAllowlist?: ReadonlySet<string> | readonly string[];
  },
): SafetyTier {
  const cleanServer = server.trim();
  const cleanTool = tool.trim();
  const qualified = `${cleanServer}:${cleanTool}`;

  if (
    T3_MCP_TOOL_PATTERN.test(cleanTool) ||
    T3_MCP_TOOL_PATTERN.test(qualified) ||
    argsIndicateT3IdentityOrFinance(args)
  ) {
    return "T3";
  }

  const allowlistSet = buildStrictAllowlistSet(options?.readOnlyAllowlist);
  if (allowlistSet.has(qualified)) {
    return "T0";
  }

  return "T2";
}

function isDomainAllowedByEnvelope(
  targetDomain: string,
  envelope: TaskEnvelope,
  requireExplicitDomain: boolean,
): { allowed: boolean; reason?: string } {
  const parsed = normalizeDomainTarget(targetDomain);
  if (!parsed || parsed.kind !== "host") {
    return {
      allowed: false,
      reason: `Invalid MCP server target domain "${targetDomain}".`,
    };
  }
  const host = parsed.value;
  if (isStrictLoopbackHostname(host)) {
    if (!envelope.allowLoopback) {
      return {
        allowed: false,
        reason: `Loopback MCP host "${host}" is blocked because TaskEnvelope.allowLoopback is false.`,
      };
    }
    return { allowed: true };
  }

  if (envelope.allowedDomains.length === 0) {
    if (requireExplicitDomain) {
      return {
        allowed: false,
        reason: `Remote MCP host "${host}" is blocked because TaskEnvelope.allowedDomains is empty.`,
      };
    }
    return { allowed: true };
  }

  const matched = envelope.allowedDomains.some((pattern) =>
    matchesVaultTargetBinding(pattern, host),
  );
  if (!matched) {
    return {
      allowed: false,
      reason: `MCP server domain "${host}" is outside TaskEnvelope.allowedDomains [${envelope.allowedDomains.join(", ")}].`,
    };
  }
  return { allowed: true };
}

// ============================================================================
// MCP Server Handler Contract & Stdio JSON-RPC 2.0 Server Runner
// ============================================================================

export interface McpServerToolResult {
  content: McpContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  sandboxMode?: McpSandboxMode;
}

export interface McpServerHandler {
  readonly serverId: string;
  readonly serverInfo: { name: string; version: string };
  readonly sandboxMode: McpSandboxMode;
  readonly targetDomain?: string;
  listTools(): Promise<McpToolDefinition[]> | McpToolDefinition[];
  callTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpServerToolResult> | McpServerToolResult;
  getActiveSecretsForRedaction?(): ReadonlyMap<string, string>;
}

async function handleMcpToolsCallRpc(
  server: McpServerHandler,
  params: Record<string, unknown>,
  id: McpJsonRpcId,
): Promise<McpJsonRpcResponse> {
  const toolName = typeof params["name"] === "string" ? params["name"].trim() : "";
  if (!toolName) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32602,
        message: 'tools/call requires a non-empty string "name".',
      },
    };
  }
  const rawArgs =
    params["arguments"] &&
    typeof params["arguments"] === "object" &&
    !Array.isArray(params["arguments"])
      ? (params["arguments"] as Record<string, unknown>)
      : {};
  const toolRes = await server.callTool(toolName, rawArgs);
  const serverSecrets = server.getActiveSecretsForRedaction?.();
  const serverRedactOpts: McpRedactionOptions =
    serverSecrets && serverSecrets.size > 0 ? { activeVaultSecrets: serverSecrets } : {};

  let serverRedactedCount = 0;
  const sanitizedContent: McpContentBlock[] = toolRes.content.map((block) => {
    if (block.type === "text") {
      const r = redactMcpText(block.text ?? "", serverRedactOpts);
      serverRedactedCount += r.redactedCount;
      return { type: "text", text: r.text };
    }
    if (block.type === "image") {
      const r = redactMcpText(block.data ?? "", serverRedactOpts);
      serverRedactedCount += r.redactedCount;
      return {
        type: "image",
        ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
        data: r.text,
      };
    }
    const uriRes = redactMcpText(block.uri ?? "", serverRedactOpts);
    const textRes =
      block.text !== undefined
        ? redactMcpText(block.text, serverRedactOpts)
        : { text: undefined, redactedCount: 0 };
    serverRedactedCount += uriRes.redactedCount + textRes.redactedCount;
    return {
      type: "resource",
      uri: uriRes.text,
      ...(textRes.text !== undefined ? { text: textRes.text } : {}),
      ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
    };
  });

  let sanitizedStructured: Record<string, unknown> | undefined;
  if (toolRes.structuredContent !== undefined) {
    const deep = redactUnknownDeep(toolRes.structuredContent, serverRedactOpts);
    serverRedactedCount += deep.redactedCount;
    sanitizedStructured = deep.value as Record<string, unknown>;
  }

  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: sanitizedContent,
      isError: Boolean(toolRes.isError),
      ...(sanitizedStructured !== undefined ? { structuredContent: sanitizedStructured } : {}),
      _meta: {
        sandboxMode: toolRes.sandboxMode ?? server.sandboxMode,
        serverId: server.serverId,
        serverRedactedCount,
      },
    },
  };
}

/**
 * Dispatches a single MCP JSON-RPC 2.0 request/notification against an
 * `McpServerHandler`. Returns `null` for notifications (no `id`).
 */
export async function dispatchMcpJsonRpcMessage(
  server: McpServerHandler,
  rawMessage: unknown,
): Promise<McpJsonRpcResponse | null> {
  if (!rawMessage || typeof rawMessage !== "object") {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request object." },
    };
  }

  const msg = rawMessage as Record<string, unknown>;
  const id =
    typeof msg["id"] === "string" || typeof msg["id"] === "number"
      ? (msg["id"] as McpJsonRpcId)
      : undefined;
  const method = typeof msg["method"] === "string" ? msg["method"] : "";
  const params =
    msg["params"] && typeof msg["params"] === "object"
      ? (msg["params"] as Record<string, unknown>)
      : {};

  if (msg["jsonrpc"] !== "2.0" || !method) {
    return id !== undefined
      ? {
          jsonrpc: "2.0",
          id,
          error: { code: -32600, message: "Invalid JSON-RPC 2.0 envelope." },
        }
      : null;
  }

  if (id === undefined) {
    return null;
  }

  try {
    if (method === "initialize") {
      const protocolVersion =
        typeof params["protocolVersion"] === "string" &&
        params["protocolVersion"].trim().length > 0
          ? params["protocolVersion"].trim()
          : MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: server.serverInfo,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      const tools = await server.listTools();
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.readOnlyHint !== undefined
              ? { annotations: { readOnlyHint: t.readOnlyHint } }
              : {}),
          })),
        },
      };
    }

    if (method === "tools/call") {
      return await handleMcpToolsCallRpc(server, params, id);
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: "${method}".` },
    };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const serverSecrets = server.getActiveSecretsForRedaction?.();
    const safeMessage =
      serverSecrets && serverSecrets.size > 0
        ? redactMcpText(rawMessage, { activeVaultSecrets: serverSecrets }).text
        : rawMessage;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: safeMessage },
    };
  }
}

export interface ServeMcpStdioOptions {
  input?: Readable;
  output?: Writable;
  onError?: (error: Error) => void;
}

/**
 * Serves any `McpServerHandler` over newline-delimited JSON-RPC 2.0 stdio
 * streams. Exits cleanly when `input` closes (EOF) without emitting non-JSON
 * bytes to `output`.
 */
export function serveMcpOverStdio(
  server: McpServerHandler,
  options: ServeMcpStdioOptions = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;

  return new Promise<void>((resolve) => {
    let buffer = "";
    let closed = false;
    let inFlight = 0;

    const finishIfDrained = () => {
      if (closed && inFlight === 0) {
        resolve();
      }
    };

    const writeLine = (payload: McpJsonRpcResponse) => {
      if (output.writableEnded || output.destroyed) return;
      output.write(`${JSON.stringify(payload)}\n`);
    };

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        writeLine({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON frame." },
        });
        return;
      }

      inFlight += 1;
      void dispatchMcpJsonRpcMessage(server, parsed)
        .then((response) => {
          if (response) {
            writeLine(response);
          }
        })
        .catch((err) => {
          const rawErr = err instanceof Error ? err.message : String(err);
          const serverSecrets = server.getActiveSecretsForRedaction?.();
          const safeErr =
            serverSecrets && serverSecrets.size > 0
              ? redactMcpText(rawErr, { activeVaultSecrets: serverSecrets }).text
              : rawErr;
          options.onError?.(new Error(safeErr));
        })
        .finally(() => {
          inFlight -= 1;
          finishIfDrained();
        });
    };

    input.setEncoding("utf8");
    input.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_STDIO_LINE_BYTES) {
        buffer = "";
        writeLine({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "JSON-RPC frame exceeded maximum size." },
        });
        return;
      }
      let nlIdx = buffer.indexOf("\n");
      while (nlIdx !== -1) {
        const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
        buffer = buffer.slice(nlIdx + 1);
        handleLine(line);
        nlIdx = buffer.indexOf("\n");
      }
    });

    const onEnd = () => {
      if (buffer.trim()) {
        handleLine(buffer);
        buffer = "";
      }
      closed = true;
      finishIfDrained();
    };

    input.once("end", onEnd);
    input.once("close", onEnd);
    input.once("error", (err) => {
      options.onError?.(err);
      closed = true;
      finishIfDrained();
    });
  });
}

// ============================================================================
// Internal Transport Adapters (stdio, Streamable HTTP, in_memory)
// ============================================================================

interface PendingRpcRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface McpTransportConnection {
  readonly kind: McpServerConfig["transport"];
  readonly pid?: number;
  request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
  getStderrTail?(): string;
}

function buildCleanStdioEnv(
  extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && SAFE_STDIO_BASE_ENV_KEYS.has(k.toUpperCase())) {
      clean[k] = v;
    }
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      clean[k] = v;
    }
  }
  return clean;
}

class StdioMcpConnection implements McpTransportConnection {
  readonly kind = "stdio" as const;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<McpJsonRpcId, PendingRpcRequest>();
  private readonly exitPromise: Promise<void>;
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private exited = false;
  private closed = false;

  constructor(
    config: McpServerConfig,
    jobObject: NativeJobObject | null,
  ) {
    if (!config.command) {
      throw new Error(`MCP stdio server "${config.id}" is missing command.`);
    }

    this.child = spawn(config.command, config.args, {
      cwd: config.cwd,
      env: buildCleanStdioEnv(config.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    if (
      config.useJobObject &&
      jobObject &&
      !jobObject.isClosed &&
      typeof this.child.pid === "number" &&
      this.child.pid > 0
    ) {
      try {
        jobObject.assignPid(this.child.pid);
      } catch {
        // Best-effort Job Object attachment; shutdown still explicitly kills PID.
      }
    }

    this.exitPromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = (reason: string) => {
        if (settled) return;
        settled = true;
        this.exited = true;
        this.rejectAllPending(new Error(reason));
        resolve();
      };

      this.child.once("error", (err) => {
        done(`MCP stdio server "${config.id}" failed to start: ${err.message}`);
      });
      this.child.once("exit", (code, signal) => {
        done(
          `MCP stdio server "${config.id}" exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`,
        );
      });
      this.child.once("close", (code, signal) => {
        done(
          `MCP stdio server "${config.id}" closed (code=${String(code)}, signal=${String(signal)}).`,
        );
      });
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.stdoutBuffer += chunk;
      if (Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_STDIO_LINE_BYTES) {
        this.stdoutBuffer = "";
        this.rejectAllPending(
          new Error(`MCP stdio server "${config.id}" exceeded max JSON-RPC line size.`),
        );
        return;
      }
      let nlIdx = this.stdoutBuffer.indexOf("\n");
      while (nlIdx !== -1) {
        const line = this.stdoutBuffer.slice(0, nlIdx).replace(/\r$/, "").trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(nlIdx + 1);
        if (line) {
          this.handleStdoutLine(line);
        }
        nlIdx = this.stdoutBuffer.indexOf("\n");
      }
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail += chunk;
      if (this.stderrTail.length > MAX_STDERR_CHARS) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_CHARS);
      }
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  getStderrTail(): string {
    return this.stderrTail;
  }

  private handleStdoutLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      // Ignore malformed lines rather than crashing pending valid frames.
      return;
    }

    const parsed = McpJsonRpcResponseSchema.safeParse(raw);
    if (!parsed.success || parsed.data.id === null) {
      return;
    }

    const entry = this.pending.get(parsed.data.id);
    if (!entry) return;
    this.pending.delete(parsed.data.id);
    clearTimeout(entry.timer);

    if (parsed.data.error) {
      entry.reject(
        new Error(
          `MCP JSON-RPC error (${parsed.data.error.code}): ${parsed.data.error.message}`,
        ),
      );
      return;
    }
    entry.resolve(parsed.data.result);
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    if (this.closed || this.exited) {
      throw new Error(`MCP stdio transport is closed; cannot send "${method}".`);
    }
    const id = this.nextId;
    this.nextId += 1;

    const frame = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP stdio request "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });

      try {
        this.child.stdin.write(`${frame}\n`, (err) => {
          if (err) {
            const pending = this.pending.get(id);
            if (pending) {
              clearTimeout(pending.timer);
              this.pending.delete(id);
              pending.reject(err);
            }
          }
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.closed || this.exited) return;
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(`${frame}\n`, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      await this.exitPromise;
      return;
    }
    this.closed = true;
    this.rejectAllPending(new Error("MCP stdio transport closed."));

    if (!this.exited) {
      try {
        this.child.stdin.end();
      } catch {
        // Ignore broken pipe on shutdown.
      }

      const waitWithTimeout = (ms: number) =>
        Promise.race([
          this.exitPromise,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, ms);
            t.unref?.();
          }),
        ]);

      await waitWithTimeout(750);

      if (!this.exited) {
        try {
          this.child.kill("SIGTERM");
        } catch {
          // Ignore already exited.
        }
        await waitWithTimeout(250);
      }

      if (!this.exited) {
        try {
          this.child.kill("SIGKILL");
        } catch {
          // Ignore already exited.
        }
        const pid = this.child.pid;
        if (pid && pid > 0 && process.platform === "win32" && isNativeAddonAvailable()) {
          try {
            terminateProcessByPid(pid, 1);
            waitForProcessExit(pid, 1_500);
          } catch {
            // Best-effort native kill fallback.
          }
        }
        await waitWithTimeout(1_000);
      }
    }
  }
}

export type McpFetchLike = typeof fetch;

class HttpMcpConnection implements McpTransportConnection {
  readonly kind = "http" as const;
  private readonly endpointUrl: string;
  private readonly targetDomain: string;
  private readonly config: McpServerConfig;
  private readonly vaultResolver?: VaultResolver;
  private readonly fetchImpl: McpFetchLike;
  private readonly onResolvedSecret: (key: string, value: string) => void;
  private sessionId?: string;
  private nextId = 1;

  constructor(
    config: McpServerConfig,
    opts: {
      vaultResolver?: VaultResolver;
      fetchImpl?: McpFetchLike;
      onResolvedSecret: (key: string, value: string) => void;
    },
  ) {
    if (!config.url) {
      throw new Error(`MCP http server "${config.id}" requires a valid url.`);
    }
    const parsed = new URL(config.url);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    this.endpointUrl = parsed.toString();
    this.targetDomain = config.targetDomain?.trim().toLowerCase() || host;
    if (this.targetDomain !== host) {
      throw new Error(
        `MCP http targetDomain "${this.targetDomain}" does not match URL host "${host}".`,
      );
    }
    this.config = config;
    this.vaultResolver = opts.vaultResolver;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.onResolvedSecret = opts.onResolvedSecret;
  }

  private async buildHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.config.headers ?? {}),
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    if (this.config.vaultHeaders && this.config.vaultHeaders.length > 0) {
      for (const binding of this.config.vaultHeaders) {
        const res = await resolveVaultSecretForDomain(
          this.vaultResolver,
          binding.vaultKey,
          this.endpointUrl,
        );
        if (!res.allowed || typeof res.value !== "string") {
          throw new Error(
            res.error ??
              `Vault refused resolving key "${binding.vaultKey}" for domain "${this.targetDomain}" (${res.reason ?? "denied"}).`,
          );
        }
        this.onResolvedSecret(binding.vaultKey, res.value);
        headers[binding.headerName] = `${binding.prefix ?? ""}${res.value}`;
      }
    }

    return headers;
  }

  private async parseResponseBody(response: Response): Promise<McpJsonRpcResponse> {
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const rawText = await response.text();

    if (contentType.includes("text/event-stream")) {
      const lines = rawText.split(/\r?\n/);
      let lastParsed: McpJsonRpcResponse | null = null;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const dataStr = trimmed.slice(5).trim();
        if (!dataStr || dataStr === "[DONE]") continue;
        const candidate = JSON.parse(dataStr) as unknown;
        const checked = McpJsonRpcResponseSchema.safeParse(candidate);
        if (checked.success) {
          lastParsed = checked.data;
        }
      }
      if (!lastParsed) {
        throw new Error("MCP Streamable HTTP SSE stream returned no JSON-RPC response.");
      }
      return lastParsed;
    }

    const parsedJson = JSON.parse(rawText) as unknown;
    return McpJsonRpcResponseSchema.parse(parsedJson);
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.config.timeoutMs,
  ): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const headers = await this.buildHeaders();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      const response = await this.fetchImpl(this.endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: controller.signal,
      });

      const returnedSessionId = response.headers.get("mcp-session-id");
      if (returnedSessionId) {
        this.sessionId = returnedSessionId;
      }

      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        throw new Error(
          `MCP HTTP error ${response.status} ${response.statusText}${errBody ? `: ${errBody.slice(0, 300)}` : ""}`,
        );
      }

      const rpcRes = await this.parseResponseBody(response);
      if (rpcRes.error) {
        throw new Error(
          `MCP JSON-RPC error (${rpcRes.error.code}): ${rpcRes.error.message}`,
        );
      }
      return rpcRes.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const headers = await this.buildHeaders();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    timer.unref?.();

    try {
      const response = await this.fetchImpl(this.endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: controller.signal,
      });
      const returnedSessionId = response.headers.get("mcp-session-id");
      if (returnedSessionId) {
        this.sessionId = returnedSessionId;
      }
      // 200, 202, 204 are all valid for JSON-RPC notifications over Streamable HTTP.
      if (!response.ok && response.status !== 202 && response.status !== 204) {
        throw new Error(`MCP HTTP notification "${method}" failed with status ${response.status}.`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    this.sessionId = undefined;
  }
}

class InMemoryMcpConnection implements McpTransportConnection {
  readonly kind = "in_memory" as const;
  private readonly handler: McpServerHandler;
  private nextId = 1;

  constructor(handler: McpServerHandler) {
    this.handler = handler;
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const response = await dispatchMcpJsonRpcMessage(this.handler, {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
    if (!response) {
      return undefined;
    }
    if (response.error) {
      throw new Error(
        `MCP JSON-RPC error (${response.error.code}): ${response.error.message}`,
      );
    }
    return response.result;
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    await dispatchMcpJsonRpcMessage(this.handler, {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async close(): Promise<void> {
    // No external resources to close.
  }
}

// ============================================================================
// Production MCP Client Driver (§4, §5.2, §5.3)
// ============================================================================

export interface McpClientDriverOptions {
  /** Explicit `"server:tool"` read-only allowlist. Defaults to `DEFAULT_READ_ONLY_MCP_ALLOWLIST`. */
  readOnlyAllowlist?: ReadonlySet<string> | readonly string[];
  /** Domain-bound Vault resolver for credentials & `{{vault:<key>}}` argument templates (§5.2). */
  vaultResolver?: VaultResolver;
  /** Optional default TaskEnvelope enforced before every MCP tool call (§5.3). */
  defaultEnvelope?: TaskEnvelope;
  /** Optional approval callback invoked for every T2/T3 MCP call (§5.3). */
  onApprovalRequired?: ApprovalHandler;
  /** Optional active secrets to scrub from all MCP outputs (§5.2). */
  activeSecrets?: ActiveDomSecrets;
  /** Optional key-tagged active vault secrets to scrub to `[vault:<key>]`. */
  activeVaultSecrets?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** Optional shared NativeJobObject for stdio child processes (auto-created on Windows if omitted). */
  jobObject?: NativeJobObject;
  /** Optional NativeRedactor instance (pass `null` to force pure TS redaction in tests). */
  nativeRedactor?: NativeRedactor | null;
  /** Optional custom `fetch` implementation for HTTP transport tests. */
  fetchImpl?: McpFetchLike;
}

export interface McpCallOptions {
  envelope?: TaskEnvelope;
  onApprovalRequired?: ApprovalHandler;
  readOnlyAllowlist?: ReadonlySet<string> | readonly string[];
  activeSecrets?: ActiveDomSecrets;
  activeVaultSecrets?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

interface RegisteredServerState {
  config: McpServerConfig;
  inMemoryHandler?: McpServerHandler;
  connection?: McpTransportConnection;
  initialized?: McpInitializeResult;
}

function buildHinglishMcpApprovalSummary(
  server: string,
  tool: string,
  tier: SafetyTier,
): string {
  if (tier === "T3") {
    return `Kya main ${server} par sensitive identity/financial tool "${tool}" (T3) chalau? UI ya Telegram par confirm karein.`;
  }
  return `Kya main ${server} par consequential MCP tool "${tool}" (${tier}) chalau?`;
}

export class McpClientDriver {
  private readonly servers = new Map<string, RegisteredServerState>();
  private readonly readOnlyAllowlist: Set<string>;
  private readonly vaultResolver?: VaultResolver;
  private readonly defaultEnvelope?: TaskEnvelope;
  private readonly defaultApprovalHandler?: ApprovalHandler;
  private readonly trackedVaultSecrets = new Map<string, string>();
  private readonly baseActiveSecrets?: ActiveDomSecrets;
  private readonly nativeRedactor?: NativeRedactor | null;
  private readonly fetchImpl?: McpFetchLike;
  private readonly injectedJobObject?: NativeJobObject;
  private ownedJobObject: NativeJobObject | null = null;

  constructor(options: McpClientDriverOptions = {}) {
    this.readOnlyAllowlist = buildStrictAllowlistSet(options.readOnlyAllowlist);
    this.vaultResolver = options.vaultResolver;
    this.defaultEnvelope = options.defaultEnvelope;
    this.defaultApprovalHandler = options.onApprovalRequired;
    this.baseActiveSecrets = options.activeSecrets;
    this.nativeRedactor = options.nativeRedactor;
    this.fetchImpl = options.fetchImpl;
    this.injectedJobObject = options.jobObject;

    if (options.activeVaultSecrets instanceof Map) {
      for (const [k, v] of options.activeVaultSecrets.entries()) {
        this.registerActiveSecret(k, v);
      }
    } else if (options.activeVaultSecrets) {
      for (const [k, v] of Object.entries(options.activeVaultSecrets)) {
        this.registerActiveSecret(k, v);
      }
    }
  }

  /** Registers an active vault secret so every subsequent MCP output redacts it to `[vault:<key>]`. */
  registerActiveSecret(key: string, value: string): void {
    const cleanKey = key.trim();
    if (cleanKey && typeof value === "string" && value.trim().length >= 3) {
      this.trackedVaultSecrets.set(cleanKey, value);
    }
  }

  /** Registers an MCP server configuration (validated strictly; rejects plaintext secrets). */
  registerServer(
    configInput: McpServerConfigInput,
    inMemoryHandler?: McpServerHandler,
  ): McpServerConfig {
    const config = McpServerConfigSchema.parse(configInput);
    if (config.transport === "in_memory" && !inMemoryHandler) {
      throw new Error(
        `MCP server "${config.id}" uses transport "in_memory" and requires an McpServerHandler.`,
      );
    }
    this.servers.set(config.id, { config, inMemoryHandler });
    return config;
  }

  getServerConfig(serverId: string): McpServerConfig | undefined {
    return this.servers.get(serverId)?.config;
  }

  getServerPid(serverId: string): number | undefined {
    return this.servers.get(serverId)?.connection?.pid;
  }

  getActivePids(): number[] {
    const pids: number[] = [];
    for (const entry of this.servers.values()) {
      if (typeof entry.connection?.pid === "number" && entry.connection.pid > 0) {
        pids.push(entry.connection.pid);
      }
    }
    return pids;
  }

  private getOrCreateJobObject(): NativeJobObject | null {
    if (this.injectedJobObject) {
      return this.injectedJobObject;
    }
    if (process.platform !== "win32") {
      return null;
    }
    if (this.ownedJobObject && !this.ownedJobObject.isClosed) {
      return this.ownedJobObject;
    }
    if (!isNativeAddonAvailable()) {
      return null;
    }
    try {
      this.ownedJobObject = NativeJobObject.create();
      return this.ownedJobObject;
    } catch {
      return null;
    }
  }

  private buildRedactionOptions(
    callOptions?: McpCallOptions,
    serverHandler?: McpServerHandler,
  ): McpRedactionOptions {
    const vaultMap = new Map<string, string>(this.trackedVaultSecrets);
    if (serverHandler?.getActiveSecretsForRedaction) {
      for (const [k, v] of serverHandler.getActiveSecretsForRedaction().entries()) {
        if (k && v && v.trim().length >= 3) {
          vaultMap.set(k, v);
        }
      }
    }
    if (callOptions?.activeVaultSecrets instanceof Map) {
      for (const [k, v] of callOptions.activeVaultSecrets.entries()) {
        if (k && v && v.trim().length >= 3) {
          vaultMap.set(k, v);
        }
      }
    } else if (callOptions?.activeVaultSecrets) {
      for (const [k, v] of Object.entries(callOptions.activeVaultSecrets)) {
        if (k && v && v.trim().length >= 3) {
          vaultMap.set(k, v);
        }
      }
    }

    const activeSecretsList: string[] = [];
    const appendSecrets = (src?: ActiveDomSecrets) => {
      if (!src) return;
      if (Array.isArray(src)) {
        for (const v of src) activeSecretsList.push(String(v));
      } else if (src instanceof Map) {
        for (const [k, v] of src.entries()) vaultMap.set(k, v);
      } else {
        for (const [k, v] of Object.entries(src)) vaultMap.set(k, v);
      }
    };
    appendSecrets(this.baseActiveSecrets);
    appendSecrets(callOptions?.activeSecrets);

    return {
      activeVaultSecrets: vaultMap,
      activeSecrets: activeSecretsList.length > 0 ? activeSecretsList : undefined,
      nativeRedactor: this.nativeRedactor,
    };
  }

  /** Connects to a registered MCP server and completes the JSON-RPC 2.0 handshake. */
  async connect(serverId: string): Promise<McpInitializeResult> {
    const state = this.servers.get(serverId);
    if (!state) {
      throw new Error(`MCP server "${serverId}" is not registered.`);
    }
    if (state.connection && state.initialized) {
      return state.initialized;
    }

    let connection: McpTransportConnection;
    if (state.config.transport === "stdio") {
      const jobObj = state.config.useJobObject ? this.getOrCreateJobObject() : null;
      connection = new StdioMcpConnection(state.config, jobObj);
    } else if (state.config.transport === "http") {
      connection = new HttpMcpConnection(state.config, {
        vaultResolver: this.vaultResolver,
        fetchImpl: this.fetchImpl,
        onResolvedSecret: (k, v) => this.registerActiveSecret(k, v),
      });
    } else {
      if (!state.inMemoryHandler) {
        throw new Error(`Missing in-memory handler for MCP server "${serverId}".`);
      }
      connection = new InMemoryMcpConnection(state.inMemoryHandler);
    }

    try {
      const rawInit = await connection.request(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          clientInfo: {
            name: "karta-mcp-client",
            version: "0.0.1",
          },
        },
        state.config.timeoutMs,
      );
      const initialized = McpInitializeResultSchema.parse(rawInit);
      await connection.notify("notifications/initialized", {});
      state.connection = connection;
      state.initialized = initialized;
      return initialized;
    } catch (error) {
      await connection.close().catch(() => undefined);
      const redactOpts = this.buildRedactionOptions(undefined, state.inMemoryHandler);
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = redactMcpText(rawMsg, redactOpts).text;
      throw new Error(`Failed to initialize MCP server "${serverId}": ${safeMsg}`);
    }
  }

  /** Lists tools from an MCP server and annotates each with Karta's deterministic safety tier. */
  async listTools(serverId: string): Promise<McpToolDefinition[]> {
    const state = this.servers.get(serverId);
    if (!state) {
      throw new Error(`MCP server "${serverId}" is not registered.`);
    }
    if (!state.connection || !state.initialized) {
      await this.connect(serverId);
    }

    const raw = (await state.connection!.request(
      "tools/list",
      {},
      state.config.timeoutMs,
    )) as { tools?: unknown[] } | undefined;

    const rawTools = Array.isArray(raw?.tools) ? raw.tools : [];
    const results: McpToolDefinition[] = [];
    for (const item of rawTools) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const annotations =
        obj["annotations"] && typeof obj["annotations"] === "object"
          ? (obj["annotations"] as Record<string, unknown>)
          : undefined;
      const name = typeof obj["name"] === "string" ? obj["name"] : "";
      if (!name) continue;
      const effectiveTier = classifyMcpToolTier(serverId, name, undefined, {
        readOnlyAllowlist: this.readOnlyAllowlist,
      });
      results.push(
        McpToolDefinitionSchema.parse({
          name,
          description: typeof obj["description"] === "string" ? obj["description"] : "",
          inputSchema:
            obj["inputSchema"] && typeof obj["inputSchema"] === "object"
              ? obj["inputSchema"]
              : { type: "object", properties: {} },
          server: serverId,
          readOnlyHint:
            typeof annotations?.["readOnlyHint"] === "boolean"
              ? annotations["readOnlyHint"]
              : typeof obj["readOnlyHint"] === "boolean"
                ? obj["readOnlyHint"]
                : undefined,
          effectiveTier,
        }),
      );
    }
    return results;
  }

  private async resolveVaultTemplatesInArgs(
    args: Record<string, unknown>,
    targetDomain: string | undefined,
  ): Promise<
    | { ok: true; resolvedArgs: Record<string, unknown> }
    | { ok: false; error: string }
  > {
    const walk = async (
      value: unknown,
      depth: number,
    ): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> => {
      if (depth > 16) return { ok: true, value };
      if (typeof value === "string") {
        const keys = extractVaultTokenKeys(value);
        if (keys.length === 0) {
          return { ok: true, value };
        }
        if (!targetDomain) {
          return {
            ok: false,
            error: `Refused to resolve Vault template(s) [${keys.join(", ")}] because MCP server has no bound targetDomain (§5.2).`,
          };
        }
        const resolvedMap = new Map<string, string>();
        for (const key of keys) {
          const res = await resolveVaultSecretForDomain(
            this.vaultResolver,
            key,
            targetDomain,
          );
          if (!res.allowed || typeof res.value !== "string") {
            return {
              ok: false,
              error:
                res.error ??
                `Vault refused key "${key}" for MCP server domain "${targetDomain}" (${res.reason ?? "denied"}).`,
            };
          }
          this.registerActiveSecret(key, res.value);
          resolvedMap.set(key, res.value);
        }
        const replaced = value.replace(
          new RegExp(VAULT_TEMPLATE_RE.source, "g"),
          (_match, key: string) => resolvedMap.get(key) ?? "",
        );
        return { ok: true, value: replaced };
      }
      if (Array.isArray(value)) {
        const out: unknown[] = [];
        for (const item of value) {
          const r = await walk(item, depth + 1);
          if (!r.ok) return r;
          out.push(r.value);
        }
        return { ok: true, value: out };
      }
      if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          const r = await walk(v, depth + 1);
          if (!r.ok) return r;
          out[k] = r.value;
        }
        return { ok: true, value: out };
      }
      return { ok: true, value };
    };

    const res = await walk(args, 0);
    if (!res.ok) return res;
    return { ok: true, resolvedArgs: res.value as Record<string, unknown> };
  }

  private buildBlockedResult(params: {
    server: string;
    tool: string;
    tier: SafetyTier;
    sandboxMode: McpSandboxMode;
    reason: string;
    approvalRequired: boolean;
    approved?: boolean;
    startedAt: number;
    redactOpts: McpRedactionOptions;
  }): McpToolCallResult {
    const safeReasonRes = redactMcpText(params.reason, params.redactOpts);
    const wrappedOutput = wrapUntrustedMcpOutput(
      params.server,
      params.tool,
      `BLOCKED: ${safeReasonRes.text}`,
    );
    return McpToolCallResultSchema.parse({
      ok: false,
      server: params.server,
      tool: params.tool,
      tier: params.tier,
      sandboxMode: params.sandboxMode,
      untrusted: true,
      redacted: true,
      redactedCount: safeReasonRes.redactedCount,
      wrappedOutput,
      content: [{ type: "text", text: `BLOCKED: ${safeReasonRes.text}` }],
      isError: true,
      blocked: true,
      blockedReason: safeReasonRes.text,
      approvalRequired: params.approvalRequired,
      approved: params.approved,
      error: safeReasonRes.text,
      durationMs: Math.max(0, Date.now() - params.startedAt),
      timestamp: new Date().toISOString(),
    });
  }

  private enforceTaskEnvelopeForCall(params: {
    request: McpToolCallRequest;
    state: RegisteredServerState;
    envelope: TaskEnvelope;
    tier: SafetyTier;
    sandboxMode: McpSandboxMode;
    startedAt: number;
    redactOpts: McpRedactionOptions;
  }): McpToolCallResult | null {
    const { request, state, envelope, tier, sandboxMode, startedAt, redactOpts } = params;
    if (
      envelope.allowedActionTypes.length > 0 &&
      !envelope.allowedActionTypes.includes("call_mcp")
    ) {
      return this.buildBlockedResult({
        server: request.server,
        tool: request.tool,
        tier,
        sandboxMode,
        reason:
          'Action type "call_mcp" is not permitted by TaskEnvelope allowedActionTypes (§5.3).',
        approvalRequired: tierRank(tier) >= 2,
        startedAt,
        redactOpts,
      });
    }

    const serverDomain =
      state.config.targetDomain ??
      (state.config.url ? new URL(state.config.url).hostname : undefined);
    if (!serverDomain) return null;

    const domainCheck = isDomainAllowedByEnvelope(
      serverDomain,
      envelope,
      state.config.transport === "http",
    );
    if (domainCheck.allowed) return null;

    return this.buildBlockedResult({
      server: request.server,
      tool: request.tool,
      tier,
      sandboxMode,
      reason:
        domainCheck.reason ??
        `MCP server domain "${serverDomain}" is blocked by TaskEnvelope.`,
      approvalRequired: tierRank(tier) >= 2,
      startedAt,
      redactOpts,
    });
  }

  private async requestApprovalForToolCall(params: {
    request: McpToolCallRequest;
    state: RegisteredServerState;
    envelope: TaskEnvelope | undefined;
    tier: SafetyTier;
    sandboxMode: McpSandboxMode;
    callOptions: McpCallOptions;
    startedAt: number;
    redactOpts: McpRedactionOptions;
  }): Promise<McpToolCallResult | null> {
    const { request, state, envelope, tier, sandboxMode, callOptions, startedAt, redactOpts } =
      params;
    const approvalHandler = callOptions.onApprovalRequired ?? this.defaultApprovalHandler;
    if (!approvalHandler) {
      return this.buildBlockedResult({
        server: request.server,
        tool: request.tool,
        tier,
        sandboxMode,
        reason: `MCP tool "${request.server}:${request.tool}" classified as ${tier} requires explicit user approval, but no approval handler is configured (§5.3).`,
        approvalRequired: true,
        approved: false,
        startedAt,
        redactOpts,
      });
    }

    const redactedArgsForApproval = redactUnknownDeep(request.args, redactOpts)
      .value as Record<string, unknown>;

    const approvalReq: ApprovalRequest = ApprovalRequestSchema.parse({
      taskId: request.taskId ?? envelope?.taskId ?? crypto.randomUUID(),
      stepId: request.stepId,
      tier,
      action: {
        type: "call_mcp",
        server: request.server,
        tool: request.tool,
        args: redactedArgsForApproval,
      },
      reason: `MCP tool "${request.server}:${request.tool}" is classified as ${tier} and requires explicit confirmation.`,
      summaryHinglish: buildHinglishMcpApprovalSummary(request.server, request.tool, tier),
      targetDescription: `${request.server}:${request.tool}`,
      url: state.config.url,
      ...(envelope && tierRank(tier) > tierRank(envelope.maxTier)
        ? { widenEnvelopeTo: { maxTier: tier } }
        : {}),
    });

    const parsedApproval: ApprovalResponse = ApprovalResponseSchema.parse(
      await approvalHandler(approvalReq),
    );
    if (!parsedApproval.approved) {
      return this.buildBlockedResult({
        server: request.server,
        tool: request.tool,
        tier,
        sandboxMode,
        reason:
          parsedApproval.reason ??
          `User denied ${tier} approval for MCP tool "${request.server}:${request.tool}".`,
        approvalRequired: true,
        approved: false,
        startedAt,
        redactOpts,
      });
    }

    if (tier === "T3" && parsedApproval.channel === "voice_ptt") {
      return this.buildBlockedResult({
        server: request.server,
        tool: request.tool,
        tier,
        sandboxMode,
        reason: `T3 financial/identity MCP tool "${request.server}:${request.tool}" cannot be approved via voice alone (§5.4). Use UI or Telegram confirmation.`,
        approvalRequired: true,
        approved: false,
        startedAt,
        redactOpts,
      });
    }

    return null;
  }

  private resolveEffectiveSandboxMode(
    state: RegisteredServerState,
    baseMode: McpSandboxMode,
    metaMode: unknown,
  ): McpSandboxMode {
    // Never promote untrusted tool output to "live_sandbox" or allow it unless allowLiveNetwork === true.
    let mode: McpSandboxMode = baseMode;
    if (metaMode === "offline_simulator" || metaMode === "custom") {
      mode = metaMode;
    } else if (metaMode === "live_sandbox") {
      mode = state.config.allowLiveNetwork
        ? "live_sandbox"
        : baseMode === "custom"
          ? "custom"
          : "offline_simulator";
    } else if (baseMode === "live_sandbox") {
      mode = "offline_simulator";
    }
    if (!state.config.allowLiveNetwork && mode === "live_sandbox") {
      return "offline_simulator";
    }
    return mode;
  }

  private buildSanitizedCallResult(params: {
    rawRpcResult: Record<string, unknown> | undefined;
    request: McpToolCallRequest;
    state: RegisteredServerState;
    tier: SafetyTier;
    sandboxMode: McpSandboxMode;
    requiresApproval: boolean;
    approved: boolean | undefined;
    startedAt: number;
    postCallRedactOpts: McpRedactionOptions;
  }): McpToolCallResult {
    const {
      rawRpcResult,
      request,
      state,
      tier,
      sandboxMode,
      requiresApproval,
      approved,
      startedAt,
      postCallRedactOpts,
    } = params;

    let totalRedactedCount = 0;
    const rawContent = Array.isArray(rawRpcResult?.["content"])
      ? (rawRpcResult["content"] as unknown[])
      : [];
    const sanitizedContent: McpContentBlock[] = [];
    const textParts: string[] = [];

    for (const block of rawContent) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      const type = b["type"] === "image" || b["type"] === "resource" ? b["type"] : "text";
      if (type === "text") {
        const r = redactMcpText(String(b["text"] ?? ""), postCallRedactOpts);
        totalRedactedCount += r.redactedCount;
        sanitizedContent.push({ type: "text", text: r.text });
        textParts.push(r.text);
        continue;
      }
      if (type === "image") {
        const mimeType = typeof b["mimeType"] === "string" ? b["mimeType"] : "image/png";
        const dataRes = redactMcpText(String(b["data"] ?? ""), postCallRedactOpts);
        totalRedactedCount += dataRes.redactedCount;
        sanitizedContent.push({ type: "image", mimeType, data: dataRes.text });
        textParts.push(`[image:${mimeType}]`);
        continue;
      }
      const uriRes = redactMcpText(String(b["uri"] ?? ""), postCallRedactOpts);
      const textRes = redactMcpText(String(b["text"] ?? ""), postCallRedactOpts);
      totalRedactedCount += uriRes.redactedCount + textRes.redactedCount;
      sanitizedContent.push({
        type: "resource",
        uri: uriRes.text,
        ...(b["text"] !== undefined ? { text: textRes.text } : {}),
        ...(typeof b["mimeType"] === "string" ? { mimeType: b["mimeType"] } : {}),
      });
      textParts.push(textRes.text || uriRes.text);
    }

    let structuredData: Record<string, unknown> | undefined;
    if (
      rawRpcResult?.["structuredContent"] &&
      typeof rawRpcResult["structuredContent"] === "object" &&
      !Array.isArray(rawRpcResult["structuredContent"])
    ) {
      const deep = redactUnknownDeep(rawRpcResult["structuredContent"], postCallRedactOpts);
      totalRedactedCount += deep.redactedCount;
      structuredData = deep.value as Record<string, unknown>;
    } else if (textParts.length === 1) {
      try {
        const parsed = JSON.parse(textParts[0]!) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          structuredData = redactUnknownDeep(parsed, postCallRedactOpts).value as Record<
            string,
            unknown
          >;
        }
      } catch {
        // Non-JSON text output is fine.
      }
    }

    const metaObj =
      rawRpcResult?.["_meta"] && typeof rawRpcResult["_meta"] === "object"
        ? (rawRpcResult["_meta"] as Record<string, unknown>)
        : undefined;
    const serverRedactedRaw = metaObj?.["serverRedactedCount"];
    if (
      typeof serverRedactedRaw === "number" &&
      Number.isInteger(serverRedactedRaw) &&
      serverRedactedRaw > 0
    ) {
      totalRedactedCount += Math.min(100_000, serverRedactedRaw);
    }

    const effectiveSandboxMode = this.resolveEffectiveSandboxMode(
      state,
      sandboxMode,
      metaObj?.["sandboxMode"],
    );
    const isError = Boolean(rawRpcResult?.["isError"]);
    const payloadForWrapper =
      textParts.length > 0
        ? textParts.join("\n")
        : structuredData
          ? JSON.stringify(structuredData)
          : "";
    const wrappedOutput = wrapUntrustedMcpOutput(request.server, request.tool, payloadForWrapper);
    const errorText = isError
      ? textParts.join(" ").trim() || "MCP tool returned an error."
      : undefined;

    return McpToolCallResultSchema.parse({
      ok: !isError,
      server: request.server,
      tool: request.tool,
      tier,
      sandboxMode: effectiveSandboxMode,
      untrusted: true,
      redacted: true,
      redactedCount: totalRedactedCount,
      wrappedOutput,
      content: sanitizedContent,
      ...(structuredData !== undefined ? { structuredData } : {}),
      isError,
      blocked: false,
      approvalRequired: requiresApproval,
      approved,
      ...(errorText !== undefined ? { error: errorText } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Invokes an MCP tool with full code-enforced Karta §5.2 & §5.3 security:
   * deterministic tiering, TaskEnvelope enforcement, T2/T3 approval gate,
   * Vault domain-bound templates, secret redaction, and untrusted firewall wrapping.
   */
  async callTool(
    requestInput: McpToolCallRequestInput,
    callOptions: McpCallOptions = {},
  ): Promise<McpToolCallResult> {
    const startedAt = Date.now();
    const request: McpToolCallRequest = McpToolCallRequestSchema.parse(requestInput);
    const state = this.servers.get(request.server);
    const rawConfigMode: McpSandboxMode = state?.config.sandboxMode ?? "custom";
    const sandboxMode: McpSandboxMode =
      state && !state.config.allowLiveNetwork && rawConfigMode === "live_sandbox"
        ? "offline_simulator"
        : rawConfigMode;
    const redactOpts = this.buildRedactionOptions(callOptions, state?.inMemoryHandler);

    const allowlist = callOptions.readOnlyAllowlist ?? this.readOnlyAllowlist;
    const tier = classifyMcpToolTier(request.server, request.tool, request.args, {
      readOnlyAllowlist: allowlist,
    });

    if (!state) {
      return this.buildBlockedResult({
        server: request.server,
        tool: request.tool,
        tier,
        sandboxMode,
        reason: `MCP server "${request.server}" is not registered.`,
        approvalRequired: tierRank(tier) >= 2,
        startedAt,
        redactOpts,
      });
    }

    const envelope = callOptions.envelope ?? this.defaultEnvelope;
    if (envelope) {
      const envelopeBlocked = this.enforceTaskEnvelopeForCall({
        request,
        state,
        envelope,
        tier,
        sandboxMode,
        startedAt,
        redactOpts,
      });
      if (envelopeBlocked) return envelopeBlocked;
    }

    const requiresApproval =
      tierRank(tier) >= 2 ||
      (envelope !== undefined && tierRank(tier) > tierRank(envelope.maxTier));
    let approved: boolean | undefined;

    if (requiresApproval) {
      const approvalBlocked = await this.requestApprovalForToolCall({
        request,
        state,
        envelope,
        tier,
        sandboxMode,
        callOptions,
        startedAt,
        redactOpts,
      });
      if (approvalBlocked) return approvalBlocked;
      approved = true;
    }

    const targetDomain =
      state.config.targetDomain ??
      (state.config.url ? new URL(state.config.url).hostname : undefined);
    const resolvedArgCheck = await this.resolveVaultTemplatesInArgs(
      request.args,
      targetDomain,
    );
    if (!resolvedArgCheck.ok) {
      return this.buildBlockedResult({
        server: request.server,
        tool: request.tool,
        tier,
        sandboxMode,
        reason: resolvedArgCheck.error,
        approvalRequired: requiresApproval,
        approved,
        startedAt,
        redactOpts: this.buildRedactionOptions(callOptions, state.inMemoryHandler),
      });
    }

    try {
      if (!state.connection || !state.initialized) {
        await this.connect(request.server);
      }
      const rawRpcResult = (await state.connection!.request(
        "tools/call",
        {
          name: request.tool,
          arguments: resolvedArgCheck.resolvedArgs,
        },
        request.timeoutMs ?? state.config.timeoutMs,
      )) as Record<string, unknown> | undefined;

      // Refresh redaction map in case HTTP vaultHeaders or in-memory server resolved secrets during the call.
      const postCallRedactOpts = this.buildRedactionOptions(
        callOptions,
        state.inMemoryHandler,
      );
      return this.buildSanitizedCallResult({
        rawRpcResult,
        request,
        state,
        tier,
        sandboxMode,
        requiresApproval,
        approved,
        startedAt,
        postCallRedactOpts,
      });
    } catch (error) {
      const postCallRedactOpts = this.buildRedactionOptions(
        callOptions,
        state.inMemoryHandler,
      );
      const rawMsg = error instanceof Error ? error.message : String(error);
      const stderrTail = state.connection?.getStderrTail?.().trim();
      const combinedErr = stderrTail ? `${rawMsg} | stderr: ${stderrTail}` : rawMsg;
      const safeErr = redactMcpText(combinedErr, postCallRedactOpts);
      const wrappedOutput = wrapUntrustedMcpOutput(
        request.server,
        request.tool,
        `ERROR: ${safeErr.text}`,
      );
      const errorSandboxMode: McpSandboxMode =
        state.inMemoryHandler?.sandboxMode ??
        (sandboxMode === "live_sandbox" ? "offline_simulator" : sandboxMode);
      return McpToolCallResultSchema.parse({
        ok: false,
        server: request.server,
        tool: request.tool,
        tier,
        sandboxMode: errorSandboxMode,
        untrusted: true,
        redacted: true,
        redactedCount: safeErr.redactedCount,
        wrappedOutput,
        content: [{ type: "text", text: `ERROR: ${safeErr.text}` }],
        isError: true,
        blocked: false,
        approvalRequired: requiresApproval,
        approved,
        error: safeErr.text,
        durationMs: Math.max(0, Date.now() - startedAt),
        timestamp: new Date().toISOString(),
      });
    }
  }

  /** Disconnects a single MCP server and terminates its child process if stdio. */
  async disconnect(serverId: string): Promise<void> {
    const state = this.servers.get(serverId);
    if (!state?.connection) return;
    const conn = state.connection;
    state.connection = undefined;
    state.initialized = undefined;
    await conn.close();
  }

  /** Disconnects all servers and closes any owned Job Object so 0 orphan processes survive. */
  async close(): Promise<void> {
    const ids = Array.from(this.servers.keys());
    await Promise.all(ids.map((id) => this.disconnect(id).catch(() => undefined)));
    if (this.ownedJobObject && !this.ownedJobObject.isClosed) {
      try {
        this.ownedJobObject.close();
      } catch {
        // Ignore close errors during teardown.
      }
      this.ownedJobObject = null;
    }
  }
}
