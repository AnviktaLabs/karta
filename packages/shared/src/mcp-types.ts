import { z } from "zod";
import { SafetyTierSchema } from "./actions.js";
import { isStrictLoopbackHostname } from "./config.js";

// ============================================================================
// MCP Protocol & Official Indian Sandbox Constants (§4, §5.3, §7.2)
// ============================================================================

export const MCP_PROTOCOL_VERSION = "2024-11-05" as const;

export const NIC_GST_SANDBOX_BASE_URL = "https://einv-apisandbox.nic.in" as const;
export const NIC_GST_SANDBOX_DOMAIN = "einv-apisandbox.nic.in" as const;

export const API_SETU_SANDBOX_BASE_URL = "https://sandbox.api-setu.in" as const;
export const API_SETU_SANDBOX_DOMAIN = "sandbox.api-setu.in" as const;

export const GST_SANDBOX_SERVER_ID = "gst-sandbox" as const;
export const API_SETU_SANDBOX_SERVER_ID = "api-setu-sandbox" as const;

export const GST_SANDBOX_VAULT_KEYS = Object.freeze({
  clientId: "gst_sandbox_client_id",
  clientSecret: "gst_sandbox_client_secret",
  gstin: "gst_sandbox_gstin",
  username: "gst_sandbox_username",
  password: "gst_sandbox_password",
} as const);

export const API_SETU_SANDBOX_VAULT_KEYS = Object.freeze({
  clientId: "apisetu_client_id",
  apiKey: "apisetu_api_key",
} as const);

/**
 * Explicit read-only MCP tool allowlist (§5.3).
 * ONLY exact `server:tool` matches on this list (or an explicitly configured
 * allowlist) may run as `T0`. Every other MCP tool defaults to `T2` (or `T3`
 * for financial/identity pulls).
 */
export const DEFAULT_READ_ONLY_MCP_ALLOWLIST = Object.freeze([
  "gst-sandbox:gst_lookup_gstin",
  "gst-sandbox:gst_get_irn_status",
  "api-setu-sandbox:apisetu_list_issuers",
  "api-setu-sandbox:apisetu_verify_dl",
  "api-setu-sandbox:apisetu_verify_rc",
] as const);

// ============================================================================
// Core MCP Transport, Allowlist & Server Config Schemas
// ============================================================================

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MCP_SERVER_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const MCP_ALLOWLIST_ENTRY_RE = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/i;
const SENSITIVE_HEADER_NAME_RE =
  /(authorization|proxy-authorization|bearer|secret|api[-_]?key|apikey|token|password|passwd|private[-_]?key|cookie|credential|x-auth)/i;
const SENSITIVE_ENV_KEY_RE =
  /(secret|api[_-]?key|password|passwd|auth[_-]?token|access[_-]?token|bearer|private[_-]?key)/i;
const VAULT_KEY_RE = /^[a-zA-Z0-9_.-]+$/;

export const McpTransportKindSchema = z.enum(["stdio", "http", "in_memory"]);
export type McpTransportKind = z.infer<typeof McpTransportKindSchema>;

export const McpSandboxModeSchema = z.enum([
  "live_sandbox",
  "offline_simulator",
  "custom",
]);
export type McpSandboxMode = z.infer<typeof McpSandboxModeSchema>;

/**
 * Strict `"server:tool"` read-only allowlist entry (§5.3).
 * Rejects bare tool names, wildcards (`*`), whitespace, and control characters.
 */
export const McpReadOnlyAllowlistEntrySchema = z
  .string()
  .min(3)
  .regex(
    MCP_ALLOWLIST_ENTRY_RE,
    'MCP read-only allowlist entries must use exact "server:tool" format with no wildcards.',
  );
export type McpReadOnlyAllowlistEntry = z.infer<
  typeof McpReadOnlyAllowlistEntrySchema
>;

/**
 * Declares an HTTP auth header whose value is resolved strictly at request time
 * via `VaultResolver.resolveForTarget(vaultKey, targetDomain)` (§5.2).
 */
export const McpVaultHeaderBindingSchema = z
  .object({
    headerName: z
      .string()
      .min(1)
      .refine((v) => !CONTROL_CHAR_RE.test(v) && !/\s/.test(v), {
        message: "HTTP headerName must not contain whitespace or control characters.",
      }),
    vaultKey: z
      .string()
      .min(1)
      .regex(VAULT_KEY_RE, "vaultKey must match /^[a-zA-Z0-9_.-]+$/."),
    prefix: z
      .string()
      .refine((v) => !CONTROL_CHAR_RE.test(v), {
        message: "Header prefix must not contain control characters.",
      })
      .optional(),
  })
  .strict();
export type McpVaultHeaderBinding = z.infer<typeof McpVaultHeaderBindingSchema>;

export const McpServerConfigSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .regex(
        MCP_SERVER_ID_RE,
        "MCP server id must be alphanumeric with '.', '-' or '_'.",
      ),
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    transport: McpTransportKindSchema,
    /** Command to spawn for `stdio` transport. */
    command: z.string().min(1).optional(),
    /** Arguments passed to `command` for `stdio` transport. */
    args: z.array(z.string()).default(() => []),
    /** Working directory for `stdio` transport. */
    cwd: z.string().min(1).optional(),
    /** Non-secret environment variables for `stdio` transport. Plaintext secrets are forbidden. */
    env: z.record(z.string(), z.string()).optional(),
    /** Endpoint URL for Streamable HTTP / JSON-RPC HTTP transport. */
    url: z.string().min(1).optional(),
    /** Non-secret static HTTP headers. Secret/auth headers must use `vaultHeaders`. */
    headers: z.record(z.string(), z.string()).optional(),
    /** Vault-only domain-bound auth headers resolved strictly via VaultResolver (§5.2). */
    vaultHeaders: z.array(McpVaultHeaderBindingSchema).optional(),
    /**
     * Domain bound for Vault credential resolution (e.g. `einv-apisandbox.nic.in`
     * or `sandbox.api-setu.in`). For `http` transport, must match the URL hostname.
     */
    targetDomain: z
      .string()
      .min(1)
      .refine((v) => !CONTROL_CHAR_RE.test(v) && !/\s/.test(v) && !v.includes("*"), {
        message: "targetDomain must be an exact hostname with no wildcards or whitespace.",
      })
      .optional(),
    sandboxMode: McpSandboxModeSchema.default("custom"),
    timeoutMs: z.number().int().positive().max(120_000).default(15_000),
    /** Attach spawned `stdio` child processes to a Windows Job Object so no orphans survive (§1.3). */
    useJobObject: z.boolean().default(true),
    /** Explicit opt-in required before attempting live external sandbox HTTP calls. */
    allowLiveNetwork: z.boolean().default(false),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.transport === "stdio") {
      if (!cfg.command?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["command"],
          message: 'MCP stdio server config requires a non-empty "command".',
        });
      }
      if (cfg.env) {
        for (const [key, val] of Object.entries(cfg.env)) {
          if (SENSITIVE_ENV_KEY_RE.test(key) && val.trim().length > 0) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["env", key],
              message: `Plaintext secret env var "${key}" is forbidden in McpServerConfig. Store credentials in Karta Vault (§5.2).`,
            });
          }
        }
      }
    }

    if (cfg.transport === "http") {
      if (!cfg.url?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["url"],
          message: 'MCP http server config requires a valid "url".',
        });
      } else if (CONTROL_CHAR_RE.test(cfg.url)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["url"],
          message: "MCP http URL must not contain control characters.",
        });
      } else {
        let parsed: URL;
        try {
          parsed = new URL(cfg.url);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["url"],
            message: `Invalid MCP http URL "${cfg.url}".`,
          });
          return;
        }
        if (parsed.username || parsed.password) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["url"],
            message: "Embedded credentials in MCP http URLs are forbidden; use vaultHeaders.",
          });
        }
        const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        if (parsed.protocol === "http:") {
          if (!isStrictLoopbackHostname(host)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["url"],
              message: `Plaintext http:// MCP endpoints are only allowed on loopback hosts (got "${host}"). Use https:// for remote servers.`,
            });
          }
        } else if (parsed.protocol !== "https:") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["url"],
            message: `Unsupported MCP URL protocol "${parsed.protocol}". Only https: (or loopback http:) is allowed.`,
          });
        }

        if (cfg.targetDomain) {
          const normalizedTarget = cfg.targetDomain.trim().toLowerCase().replace(/\.$/, "");
          const normalizedHost = host.replace(/\.$/, "");
          if (normalizedTarget !== normalizedHost) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["targetDomain"],
              message: `MCP http targetDomain "${cfg.targetDomain}" must exactly match URL hostname "${host}".`,
            });
          }
        }
      }
    }

    if (cfg.headers) {
      for (const [headerName, headerVal] of Object.entries(cfg.headers)) {
        if (CONTROL_CHAR_RE.test(headerName) || CONTROL_CHAR_RE.test(headerVal)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["headers", headerName],
            message: `HTTP header "${headerName}" contains forbidden control characters.`,
          });
        }
        if (SENSITIVE_HEADER_NAME_RE.test(headerName.trim())) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["headers", headerName],
            message: `Plaintext auth/secret HTTP header "${headerName}" is forbidden in McpServerConfig. Use vaultHeaders resolved via VaultResolver (§5.2).`,
          });
        }
      }
    }
  });
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;
export type McpServerConfigInput = z.input<typeof McpServerConfigSchema>;

// ============================================================================
// Tool Definition, Tool Call Request & Untrusted Redacted Result Schemas
// ============================================================================

export const McpToolDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  inputSchema: z
    .record(z.string(), z.unknown())
    .default(() => ({ type: "object", properties: {} })),
  server: z.string().min(1).optional(),
  /** Server-reported hint only; NEVER trusted to downgrade Karta's §5.3 safety tier. */
  readOnlyHint: z.boolean().optional(),
  /** Client-computed deterministic Karta safety tier (T0/T2/T3). */
  effectiveTier: SafetyTierSchema.optional(),
});
export type McpToolDefinition = z.infer<typeof McpToolDefinitionSchema>;

export const McpToolCallRequestSchema = z.object({
  server: z.string().min(1),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default(() => ({})),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
  taskId: z.string().min(1).optional(),
  stepId: z.string().min(1).optional(),
});
export type McpToolCallRequest = z.infer<typeof McpToolCallRequestSchema>;
export type McpToolCallRequestInput = z.input<typeof McpToolCallRequestSchema>;

export const McpContentBlockSchema = z.object({
  type: z.enum(["text", "image", "resource"]),
  text: z.string().optional(),
  mimeType: z.string().optional(),
  data: z.string().optional(),
  uri: z.string().optional(),
});
export type McpContentBlock = z.infer<typeof McpContentBlockSchema>;

export const McpToolCallResultSchema = z.object({
  ok: z.boolean(),
  server: z.string().min(1),
  tool: z.string().min(1),
  tier: SafetyTierSchema,
  sandboxMode: McpSandboxModeSchema,
  /** Always `true` — MCP output is untrusted external data (§5.3). */
  untrusted: z.literal(true).default(true),
  /** Always `true` — MCP output has passed through secret redaction (§5.2). */
  redacted: z.literal(true).default(true),
  redactedCount: z.number().int().nonnegative().default(0),
  /**
   * Firewall-wrapped output enclosed in `<untrusted_mcp_output server="..." tool="...">...</untrusted_mcp_output>`
   * with all nested closing/opening untrusted tags escaped.
   */
  wrappedOutput: z.string().min(1),
  content: z.array(McpContentBlockSchema).default(() => []),
  structuredData: z.record(z.string(), z.unknown()).optional(),
  isError: z.boolean().default(false),
  blocked: z.boolean().default(false),
  blockedReason: z.string().optional(),
  approvalRequired: z.boolean().default(false),
  approved: z.boolean().optional(),
  error: z.string().optional(),
  durationMs: z.number().nonnegative().default(0),
  timestamp: z.string().min(1),
});
export type McpToolCallResult = z.infer<typeof McpToolCallResultSchema>;

// ============================================================================
// MCP JSON-RPC 2.0 Wire Schemas
// ============================================================================

export const McpJsonRpcIdSchema = z.union([z.string(), z.number().int()]);
export type McpJsonRpcId = z.infer<typeof McpJsonRpcIdSchema>;

export const McpJsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: McpJsonRpcIdSchema,
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type McpJsonRpcRequest = z.infer<typeof McpJsonRpcRequestSchema>;

export const McpJsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type McpJsonRpcNotification = z.infer<typeof McpJsonRpcNotificationSchema>;

export const McpJsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type McpJsonRpcError = z.infer<typeof McpJsonRpcErrorSchema>;

export const McpJsonRpcResponseSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: McpJsonRpcIdSchema.nullable(),
    result: z.unknown().optional(),
    error: McpJsonRpcErrorSchema.optional(),
  })
  .refine((res) => res.result !== undefined || res.error !== undefined, {
    message: "JSON-RPC 2.0 response must include either result or error.",
  });
export type McpJsonRpcResponse = z.infer<typeof McpJsonRpcResponseSchema>;

export const McpInitializeResultSchema = z.object({
  protocolVersion: z.string().min(1),
  capabilities: z.record(z.string(), z.unknown()).default(() => ({})),
  serverInfo: z.object({
    name: z.string().min(1),
    version: z.string().min(1),
  }),
});
export type McpInitializeResult = z.infer<typeof McpInitializeResultSchema>;
