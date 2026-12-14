import { createHash, randomUUID } from "node:crypto";
import {
  API_SETU_SANDBOX_BASE_URL,
  API_SETU_SANDBOX_DOMAIN,
  API_SETU_SANDBOX_SERVER_ID,
  API_SETU_SANDBOX_VAULT_KEYS,
  GST_SANDBOX_SERVER_ID,
  GST_SANDBOX_VAULT_KEYS,
  NIC_GST_SANDBOX_BASE_URL,
  NIC_GST_SANDBOX_DOMAIN,
  type McpSandboxMode,
  type McpServerConfig,
  type McpToolDefinition,
  type VaultResolver,
} from "@anvikta-labs/karta-shared";
import {
  redactMcpText,
  resolveVaultSecretForDomain,
  type McpFetchLike,
  type McpServerHandler,
  type McpServerToolResult,
} from "./mcp-driver.js";

// ============================================================================
// Shared Indian State & Format Helpers
// ============================================================================

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z](?:[1-9A-Z]Z[0-9A-Z]|000)$/i;
const IRN_HEX_RE = /^[a-f0-9]{64}$/i;
const VEHICLE_REG_RE = /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}$/i;
const DL_NO_RE = /^[A-Z]{2}[0-9]{2}[0-9A-Z]{7,16}$/i;
const DOB_RE = /^(\d{2}-\d{2}-\d{4}|\d{4}-\d{2}-\d{2})$/;

const GST_STATE_CODES: Readonly<Record<string, string>> = Object.freeze({
  "01": "Jammu & Kashmir",
  "02": "Himachal Pradesh",
  "03": "Punjab",
  "04": "Chandigarh",
  "05": "Uttarakhand",
  "06": "Haryana",
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "10": "Bihar",
  "19": "West Bengal",
  "24": "Gujarat",
  "27": "Maharashtra",
  "29": "Karnataka",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "36": "Telangana",
});

const RTO_STATE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  DL: "Delhi",
  MH: "Maharashtra",
  KA: "Karnataka",
  UP: "Uttar Pradesh",
  TN: "Tamil Nadu",
  GJ: "Gujarat",
  RJ: "Rajasthan",
  HR: "Haryana",
  WB: "West Bengal",
  TS: "Telangana",
  KL: "Kerala",
  PB: "Punjab",
});

function jsonToolResult(
  payload: Record<string, unknown>,
  sandboxMode: McpSandboxMode,
  isError = false,
): McpServerToolResult {
  const stamped: Record<string, unknown> = {
    sandboxMode,
    simulated: sandboxMode === "offline_simulator",
    ...payload,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(stamped, null, 2) }],
    structuredContent: stamped,
    isError,
    sandboxMode,
  };
}

function normalizeStringArg(args: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return "";
}

function normalizeNumberArg(args: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "string" && val.trim().length > 0) {
      const n = Number(val);
      if (Number.isFinite(n)) return n;
    }
  }
  return Number.NaN;
}

async function callLiveSandboxEndpoint(params: {
  fetchImpl: McpFetchLike;
  baseUrl: string;
  apiPath: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  apiVersion: string;
  label: string;
  timeoutMs: number;
  activeSecrets: ReadonlyMap<string, string>;
  body?: Record<string, unknown>;
}): Promise<Record<string, unknown>> {
  const {
    fetchImpl,
    baseUrl,
    apiPath,
    method,
    headers,
    apiVersion,
    label,
    timeoutMs,
    activeSecrets,
    body,
  } = params;
  const url = `${baseUrl}${apiPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const response = await fetchImpl(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsedBody: unknown = rawText;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      // Keep raw text when response is non-JSON.
    }

    if (!response.ok) {
      const rawErrSnippet =
        typeof parsedBody === "string"
          ? parsedBody.slice(0, 240)
          : JSON.stringify(parsedBody).slice(0, 240);
      const safeErrMsg = redactMcpText(
        `${label} HTTP ${response.status} from ${apiPath}: ${rawErrSnippet}`,
        { activeVaultSecrets: activeSecrets },
      ).text;
      throw new Error(safeErrMsg);
    }

    return {
      endpoint: url,
      apiVersion,
      httpStatus: response.status,
      response: parsedBody,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const safeMsg = redactMcpText(rawMsg, { activeVaultSecrets: activeSecrets }).text;
    throw new Error(safeMsg);
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// 1. Official GST NIC e-Invoice Sandbox MCP Server (`gst-sandbox`, §7.2)
// ============================================================================

export const DEMO_GST_GSTIN_KA = "29AABCT1332L1Z5" as const;
export const DEMO_GST_GSTIN_NIC_SANDBOX = "29AABCT1332L000" as const;
export const DEMO_GST_GSTIN_MH = "27AAACR5055K1Z5" as const;
export const DEMO_GST_GSTIN_DL = "07AAACN1234F1Z2" as const;

export const DEMO_GST_IRN = createHash("sha256")
  .update(`${DEMO_GST_GSTIN_KA}|2025-26|INV|INV-KARTA-001`)
  .digest("hex");

interface SimulatedGstinRecord {
  Gstin: string;
  TradeName: string;
  LegalName: string;
  AddrBnm: string;
  AddrBno: string;
  AddrFlno: string;
  AddrSt: string;
  AddrLoc: string;
  StateCode: number;
  StateName: string;
  AddrPncd: number;
  TxpType: "REG" | "COMP" | "SEZ";
  Status: "ACT" | "CNL";
  BlkStatus: "U" | "B";
  DtReg: string;
  DtDReg: string | null;
}

interface SimulatedIrnRecord {
  AckNo: number;
  AckDt: string;
  Irn: string;
  Status: "ACT" | "CNL";
  DocNo: string;
  DocDate: string;
  DocType: string;
  SellerGstin: string;
  BuyerGstin: string;
  TotalVal: number;
  SignedQRCode: string;
  EwbNo: number | null;
  EwbDt: string | null;
  EwbValidTill: string | null;
  CancelDate?: string;
  CnlRsn?: string;
  CnlRem?: string;
}

const SEEDED_GSTIN_DIRECTORY: Readonly<Record<string, SimulatedGstinRecord>> = Object.freeze({
  [DEMO_GST_GSTIN_KA]: {
    Gstin: DEMO_GST_GSTIN_KA,
    TradeName: "Karta Tech Sandbox Pvt Ltd",
    LegalName: "Karta Tech Sandbox Private Limited",
    AddrBnm: "Tech Park Tower B",
    AddrBno: "42",
    AddrFlno: "5th Floor",
    AddrSt: "Outer Ring Road",
    AddrLoc: "Bengaluru",
    StateCode: 29,
    StateName: "Karnataka",
    AddrPncd: 560103,
    TxpType: "REG",
    Status: "ACT",
    BlkStatus: "U",
    DtReg: "2020-07-01",
    DtDReg: null,
  },
  [DEMO_GST_GSTIN_NIC_SANDBOX]: {
    Gstin: DEMO_GST_GSTIN_NIC_SANDBOX,
    TradeName: "NIC e-Invoice Sandbox Test Entity",
    LegalName: "NIC e-Invoice Sandbox Test Entity Pvt Ltd",
    AddrBnm: "NIC Sandbox Plaza",
    AddrBno: "1",
    AddrFlno: "Ground Floor",
    AddrSt: "MG Road",
    AddrLoc: "Bengaluru",
    StateCode: 29,
    StateName: "Karnataka",
    AddrPncd: 560001,
    TxpType: "REG",
    Status: "ACT",
    BlkStatus: "U",
    DtReg: "2020-01-01",
    DtDReg: null,
  },
  [DEMO_GST_GSTIN_MH]: {
    Gstin: DEMO_GST_GSTIN_MH,
    TradeName: "Sahyadri Traders Sandbox LLP",
    LegalName: "Sahyadri Traders Sandbox LLP",
    AddrBnm: "Nariman Chambers",
    AddrBno: "18",
    AddrFlno: "3rd Floor",
    AddrSt: "MG Road",
    AddrLoc: "Mumbai",
    StateCode: 27,
    StateName: "Maharashtra",
    AddrPncd: 400021,
    TxpType: "REG",
    Status: "ACT",
    BlkStatus: "U",
    DtReg: "2019-04-15",
    DtDReg: null,
  },
  [DEMO_GST_GSTIN_DL]: {
    Gstin: DEMO_GST_GSTIN_DL,
    TradeName: "Indraprastha Logistics Sandbox Pvt Ltd",
    LegalName: "Indraprastha Logistics Sandbox Private Limited",
    AddrBnm: "Connaught Plaza",
    AddrBno: "7",
    AddrFlno: "2nd Floor",
    AddrSt: "Sansad Marg",
    AddrLoc: "New Delhi",
    StateCode: 7,
    StateName: "Delhi",
    AddrPncd: 110001,
    TxpType: "REG",
    Status: "ACT",
    BlkStatus: "U",
    DtReg: "2021-01-10",
    DtDReg: null,
  },
});

export interface GstSandboxServerOptions {
  serverId?: string;
  baseUrl?: string;
  targetDomain?: string;
  vaultResolver?: VaultResolver;
  /** Must be explicitly `true` AND domain-bound Vault creds present to make live calls to einv-apisandbox.nic.in. */
  allowLiveNetwork?: boolean;
  fetchImpl?: McpFetchLike;
  timeoutMs?: number;
}

interface ResolvedGstCredentials {
  mode: "live_sandbox" | "offline_simulator";
  clientId?: string;
  clientSecret?: string;
  gstin?: string;
  fallbackReason?: string;
}

export interface GstSandboxMcpServer extends McpServerHandler {
  readonly baseUrl: string;
  readonly allowLiveNetwork: boolean;
  getSimulatedIrn(irn: string): SimulatedIrnRecord | undefined;
}

export const GST_SANDBOX_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  {
    name: "gst_lookup_gstin",
    description:
      "Look up taxpayer details by 15-character GSTIN via NIC e-Invoice API v1.03 Master GetGstinDetails (read-only T0).",
    server: GST_SANDBOX_SERVER_ID,
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        gstin: {
          type: "string",
          description: "15-character Indian GSTIN (e.g. 29AABCT1332L000).",
        },
      },
      required: ["gstin"],
    },
  },
  {
    name: "gst_get_irn_status",
    description:
      "Fetch Invoice Reference Number (IRN) acknowledgment & cancellation status via NIC e-Invoice API v1.03 (read-only T0).",
    server: GST_SANDBOX_SERVER_ID,
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        irn: {
          type: "string",
          description: "64-character lowercase hexadecimal SHA-256 IRN.",
        },
      },
      required: ["irn"],
    },
  },
  {
    name: "gst_generate_irn",
    description:
      "Generate a new e-Invoice IRN on NIC GST Sandbox v1.03 (consequential write — defaults to T2 approval).",
    server: GST_SANDBOX_SERVER_ID,
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      properties: {
        docNo: { type: "string", description: "Invoice document number (e.g. INV/2025-26/0042)." },
        docDate: { type: "string", description: "Invoice date in DD/MM/YYYY format." },
        sellerGstin: { type: "string", description: "15-char seller GSTIN." },
        buyerGstin: { type: "string", description: "15-char buyer GSTIN." },
        totalValue: { type: "number", description: "Total invoice value in INR." },
        docType: { type: "string", enum: ["INV", "CRN", "DBN"] },
        supplyType: { type: "string", enum: ["B2B", "SEZWP", "EXPWP"] },
        itemDescription: { type: "string" },
        hsnCode: { type: "string" },
      },
      required: ["docNo", "docDate", "sellerGstin", "buyerGstin", "totalValue"],
    },
  },
  {
    name: "gst_cancel_irn",
    description:
      "Cancel an active e-Invoice IRN on NIC GST Sandbox v1.03 (consequential write — defaults to T2 approval).",
    server: GST_SANDBOX_SERVER_ID,
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      properties: {
        irn: { type: "string", description: "64-character hex IRN to cancel." },
        cancelReason: {
          type: "string",
          enum: ["1", "2", "3", "4"],
          description: "NIC cancel reason code: 1=Duplicate, 2=Data Entry Mistake, 3=Order Cancelled, 4=Others.",
        },
        cancelRemarks: { type: "string", description: "Human-readable cancellation remarks." },
      },
      required: ["irn", "cancelReason", "cancelRemarks"],
    },
  },
]);

/**
 * Creates the official GST NIC e-Invoice Sandbox MCP Server (`gst-sandbox`).
 * Supports real live HTTP calls to `https://einv-apisandbox.nic.in` when Vault holds
 * domain-bound `gst_sandbox_client_id`, `gst_sandbox_client_secret`, and `gst_sandbox_gstin`
 * with `allowLiveNetwork: true`, and transparently falls back to a faithful NIC v1.03
 * offline simulator explicitly labeled `sandboxMode: "offline_simulator"`.
 */
export function createGstSandboxMcpServer(
  options: GstSandboxServerOptions = {},
): GstSandboxMcpServer {
  const serverId = options.serverId ?? GST_SANDBOX_SERVER_ID;
  const baseUrl = (options.baseUrl ?? NIC_GST_SANDBOX_BASE_URL).replace(/\/$/, "");
  const targetDomain = options.targetDomain ?? NIC_GST_SANDBOX_DOMAIN;
  const allowLiveNetwork = Boolean(options.allowLiveNetwork);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const activeSecrets = new Map<string, string>();
  let currentSandboxMode: McpSandboxMode = "offline_simulator";
  const irnStore = new Map<string, SimulatedIrnRecord>([
    [
      DEMO_GST_IRN,
      {
        AckNo: 112510000123456,
        AckDt: "2025-11-15 10:30:00",
        Irn: DEMO_GST_IRN,
        Status: "ACT",
        DocNo: "INV-KARTA-001",
        DocDate: "15/11/2025",
        DocType: "INV",
        SellerGstin: DEMO_GST_GSTIN_KA,
        BuyerGstin: DEMO_GST_GSTIN_MH,
        TotalVal: 11800,
        SignedQRCode: `NIC-SIM-QR-v1.03:${DEMO_GST_IRN.slice(0, 24)}`,
        EwbNo: 141000987654,
        EwbDt: "2025-11-15 10:35:00",
        EwbValidTill: "2025-11-17 23:59:00",
      },
    ],
  ]);

  let ackCounter = 112510000200000;

  async function resolveCredentials(): Promise<ResolvedGstCredentials> {
    if (!allowLiveNetwork) {
      currentSandboxMode = "offline_simulator";
      return {
        mode: "offline_simulator",
        fallbackReason:
          "allowLiveNetwork is false — running faithful NIC e-Invoice API v1.03 offline simulator.",
      };
    }
    if (!options.vaultResolver) {
      currentSandboxMode = "offline_simulator";
      return {
        mode: "offline_simulator",
        fallbackReason:
          "No VaultResolver configured — running faithful NIC e-Invoice API v1.03 offline simulator.",
      };
    }

    const clientIdRes = await resolveVaultSecretForDomain(
      options.vaultResolver,
      GST_SANDBOX_VAULT_KEYS.clientId,
      targetDomain,
    );
    const clientSecretRes = await resolveVaultSecretForDomain(
      options.vaultResolver,
      GST_SANDBOX_VAULT_KEYS.clientSecret,
      targetDomain,
    );
    const gstinRes = await resolveVaultSecretForDomain(
      options.vaultResolver,
      GST_SANDBOX_VAULT_KEYS.gstin,
      targetDomain,
    );

    // Domain-binding refusal is a hard security violation — never silently downgrade.
    for (const res of [clientIdRes, clientSecretRes, gstinRes]) {
      if (!res.allowed && res.reason === "target_not_allowed") {
        currentSandboxMode = "offline_simulator";
        throw new Error(
          res.error ??
            `Vault domain-binding refused key "${res.key}" for "${targetDomain}".`,
        );
      }
    }

    if (
      clientIdRes.allowed &&
      clientSecretRes.allowed &&
      gstinRes.allowed &&
      clientIdRes.value &&
      clientSecretRes.value &&
      gstinRes.value
    ) {
      activeSecrets.set(GST_SANDBOX_VAULT_KEYS.clientId, clientIdRes.value);
      activeSecrets.set(GST_SANDBOX_VAULT_KEYS.clientSecret, clientSecretRes.value);
      activeSecrets.set(GST_SANDBOX_VAULT_KEYS.gstin, gstinRes.value);
      currentSandboxMode = "live_sandbox";
      return {
        mode: "live_sandbox",
        clientId: clientIdRes.value,
        clientSecret: clientSecretRes.value,
        gstin: gstinRes.value,
      };
    }

    currentSandboxMode = "offline_simulator";
    return {
      mode: "offline_simulator",
      fallbackReason:
        "NIC GST sandbox Vault credentials (gst_sandbox_client_id / gst_sandbox_client_secret / gst_sandbox_gstin) not set — running offline simulator.",
    };
  }

  async function callLiveNicEndpoint(
    creds: ResolvedGstCredentials,
    method: "GET" | "POST",
    apiPath: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return callLiveSandboxEndpoint({
      fetchImpl,
      baseUrl,
      apiPath,
      method,
      headers: {
        client_id: creds.clientId!,
        client_secret: creds.clientSecret!,
        Gstin: creds.gstin!,
      },
      apiVersion: "v1.03",
      label: "NIC GST sandbox",
      timeoutMs,
      activeSecrets,
      body,
    });
  }

  function lookupSimulatedGstin(gstinUpper: string): SimulatedGstinRecord {
    const seeded = SEEDED_GSTIN_DIRECTORY[gstinUpper];
    if (seeded) return seeded;
    const stateCodeStr = gstinUpper.slice(0, 2);
    const stateName = GST_STATE_CODES[stateCodeStr] ?? "India";
    return {
      Gstin: gstinUpper,
      TradeName: `Sandbox Taxpayer ${gstinUpper.slice(2, 7)}`,
      LegalName: `Sandbox Taxpayer ${gstinUpper.slice(2, 7)} Private Limited`,
      AddrBnm: "Business Centre",
      AddrBno: "101",
      AddrFlno: "1st Floor",
      AddrSt: "Station Road",
      AddrLoc: stateName,
      StateCode: Number.parseInt(stateCodeStr, 10) || 29,
      StateName: stateName,
      AddrPncd: 110001,
      TxpType: "REG",
      Status: "ACT",
      BlkStatus: "U",
      DtReg: "2022-04-01",
      DtDReg: null,
    };
  }

  async function handleLookupGstin(
    creds: ResolvedGstCredentials,
    args: Record<string, unknown>,
  ): Promise<McpServerToolResult> {
    const gstin = normalizeStringArg(args, "gstin", "Gstin").toUpperCase();
    if (!GSTIN_RE.test(gstin)) {
      return jsonToolResult(
        {
          status: 0,
          endpoint: `${baseUrl}/eicore/v1.03/Master/GetGstinDetails`,
          errorDetails: [
            {
              ErrorCode: "3001",
              ErrorMessage: `Invalid 15-character GSTIN format: "${gstin}".`,
            },
          ],
        },
        creds.mode,
        true,
      );
    }

    if (creds.mode === "live_sandbox") {
      const live = await callLiveNicEndpoint(
        creds,
        "GET",
        `/eicore/v1.03/Master/GetGstinDetails/${encodeURIComponent(gstin)}`,
      );
      return jsonToolResult(live, "live_sandbox");
    }

    return jsonToolResult(
      {
        endpoint: `${baseUrl}/eicore/v1.03/Master/GetGstinDetails/${gstin}`,
        apiVersion: "v1.03",
        status: 1,
        note: creds.fallbackReason,
        data: lookupSimulatedGstin(gstin),
      },
      "offline_simulator",
    );
  }

  async function handleGetIrnStatus(
    creds: ResolvedGstCredentials,
    args: Record<string, unknown>,
  ): Promise<McpServerToolResult> {
    const irn = normalizeStringArg(args, "irn", "Irn").toLowerCase();
    if (!IRN_HEX_RE.test(irn)) {
      return jsonToolResult(
        {
          status: 0,
          endpoint: `${baseUrl}/eicore/v1.03/Invoice/irn`,
          errorDetails: [{ ErrorCode: "2150", ErrorMessage: `Invalid 64-char hex IRN: "${irn}".` }],
        },
        creds.mode,
        true,
      );
    }

    if (creds.mode === "live_sandbox") {
      const live = await callLiveNicEndpoint(
        creds,
        "GET",
        `/eicore/v1.03/Invoice/irn/${encodeURIComponent(irn)}`,
      );
      return jsonToolResult(live, "live_sandbox");
    }

    const existing = irnStore.get(irn);
    if (!existing) {
      return jsonToolResult(
        {
          endpoint: `${baseUrl}/eicore/v1.03/Invoice/irn/${irn}`,
          apiVersion: "v1.03",
          status: 0,
          note: creds.fallbackReason,
          errorDetails: [{ ErrorCode: "2283", ErrorMessage: `IRN "${irn}" not found in sandbox.` }],
        },
        "offline_simulator",
        true,
      );
    }

    return jsonToolResult(
      {
        endpoint: `${baseUrl}/eicore/v1.03/Invoice/irn/${irn}`,
        apiVersion: "v1.03",
        status: 1,
        note: creds.fallbackReason,
        data: existing,
      },
      "offline_simulator",
    );
  }

  async function handleGenerateIrn(
    creds: ResolvedGstCredentials,
    args: Record<string, unknown>,
  ): Promise<McpServerToolResult> {
    const docNo = normalizeStringArg(args, "docNo", "DocNo");
    const docDate = normalizeStringArg(args, "docDate", "DocDate");
    const sellerGstin = normalizeStringArg(args, "sellerGstin", "SellerGstin").toUpperCase();
    const buyerGstin = normalizeStringArg(args, "buyerGstin", "BuyerGstin").toUpperCase();
    const totalValue = normalizeNumberArg(args, "totalValue", "TotalVal");
    const docType = normalizeStringArg(args, "docType", "DocType").toUpperCase() || "INV";
    const supplyType = normalizeStringArg(args, "supplyType", "SupTyp").toUpperCase() || "B2B";
    const itemDescription =
      normalizeStringArg(args, "itemDescription") || "Software Consulting Services";
    const hsnCode = normalizeStringArg(args, "hsnCode") || "998314";

    if (!docNo || !docDate || !GSTIN_RE.test(sellerGstin) || !GSTIN_RE.test(buyerGstin)) {
      return jsonToolResult(
        {
          status: 0,
          endpoint: `${baseUrl}/eicore/v1.03/Invoice`,
          errorDetails: [
            {
              ErrorCode: "2140",
              ErrorMessage:
                "gst_generate_irn requires valid docNo, docDate, 15-char sellerGstin, and 15-char buyerGstin.",
            },
          ],
        },
        creds.mode,
        true,
      );
    }
    if (!Number.isFinite(totalValue) || totalValue <= 0) {
      return jsonToolResult(
        {
          status: 0,
          endpoint: `${baseUrl}/eicore/v1.03/Invoice`,
          errorDetails: [{ ErrorCode: "2141", ErrorMessage: "totalValue must be a positive number." }],
        },
        creds.mode,
        true,
      );
    }

    const nicPayload = {
      Version: "1.1",
      TranDtls: { TaxSch: "GST", SupTyp: supplyType },
      DocDtls: { Typ: docType, No: docNo, Dt: docDate },
      SellerDtls: { Gstin: sellerGstin, Stcd: sellerGstin.slice(0, 2) },
      BuyerDtls: { Gstin: buyerGstin, Stcd: buyerGstin.slice(0, 2) },
      ItemList: [
        {
          SlNo: "1",
          PrdDesc: itemDescription,
          IsServc: hsnCode.startsWith("99") ? "Y" : "N",
          HsnCd: hsnCode,
          TotAmt: totalValue,
          AssAmt: totalValue,
          TotItemVal: totalValue,
        },
      ],
      ValDtls: { AssVal: totalValue, TotInvVal: totalValue },
    };

    if (creds.mode === "live_sandbox") {
      const live = await callLiveNicEndpoint(creds, "POST", "/eicore/v1.03/Invoice", nicPayload);
      return jsonToolResult(live, "live_sandbox");
    }

    const irn = createHash("sha256")
      .update(`${sellerGstin}|2025-26|${docType}|${docNo}`)
      .digest("hex");
    ackCounter += 1;
    const ackDt = new Date().toISOString().replace("T", " ").slice(0, 19);
    const record: SimulatedIrnRecord = {
      AckNo: ackCounter,
      AckDt: ackDt,
      Irn: irn,
      Status: "ACT",
      DocNo: docNo,
      DocDate: docDate,
      DocType: docType,
      SellerGstin: sellerGstin,
      BuyerGstin: buyerGstin,
      TotalVal: totalValue,
      SignedQRCode: `NIC-SIM-QR-v1.03:${irn.slice(0, 24)}`,
      EwbNo: null,
      EwbDt: null,
      EwbValidTill: null,
    };
    irnStore.set(irn, record);

    return jsonToolResult(
      {
        endpoint: `${baseUrl}/eicore/v1.03/Invoice`,
        apiVersion: "v1.03",
        status: 1,
        note: creds.fallbackReason,
        data: record,
      },
      "offline_simulator",
    );
  }

  async function handleCancelIrn(
    creds: ResolvedGstCredentials,
    args: Record<string, unknown>,
  ): Promise<McpServerToolResult> {
    const irn = normalizeStringArg(args, "irn", "Irn").toLowerCase();
    const cancelReason = normalizeStringArg(args, "cancelReason", "CnlRsn");
    const cancelRemarks = normalizeStringArg(args, "cancelRemarks", "CnlRem");

    if (!IRN_HEX_RE.test(irn)) {
      return jsonToolResult(
        {
          status: 0,
          endpoint: `${baseUrl}/eicore/v1.03/Invoice/Cancel`,
          errorDetails: [{ ErrorCode: "2270", ErrorMessage: `Invalid IRN "${irn}".` }],
        },
        creds.mode,
        true,
      );
    }
    if (!["1", "2", "3", "4"].includes(cancelReason) || !cancelRemarks) {
      return jsonToolResult(
        {
          status: 0,
          endpoint: `${baseUrl}/eicore/v1.03/Invoice/Cancel`,
          errorDetails: [
            {
              ErrorCode: "2271",
              ErrorMessage: 'cancelReason must be "1".."4" and cancelRemarks must be non-empty.',
            },
          ],
        },
        creds.mode,
        true,
      );
    }

    if (creds.mode === "live_sandbox") {
      const live = await callLiveNicEndpoint(creds, "POST", "/eicore/v1.03/Invoice/Cancel", {
        Irn: irn,
        CnlRsn: cancelReason,
        CnlRem: cancelRemarks,
      });
      return jsonToolResult(live, "live_sandbox");
    }

    const cancelDate = new Date().toISOString().replace("T", " ").slice(0, 19);
    const existing = irnStore.get(irn);
    if (existing) {
      existing.Status = "CNL";
      existing.CancelDate = cancelDate;
      existing.CnlRsn = cancelReason;
      existing.CnlRem = cancelRemarks;
    } else {
      irnStore.set(irn, {
        AckNo: ++ackCounter,
        AckDt: cancelDate,
        Irn: irn,
        Status: "CNL",
        DocNo: "SIM-UNKNOWN",
        DocDate: "01/01/2025",
        DocType: "INV",
        SellerGstin: DEMO_GST_GSTIN_KA,
        BuyerGstin: DEMO_GST_GSTIN_MH,
        TotalVal: 0,
        SignedQRCode: `NIC-SIM-QR-v1.03:${irn.slice(0, 24)}`,
        EwbNo: null,
        EwbDt: null,
        EwbValidTill: null,
        CancelDate: cancelDate,
        CnlRsn: cancelReason,
        CnlRem: cancelRemarks,
      });
    }

    return jsonToolResult(
      {
        endpoint: `${baseUrl}/eicore/v1.03/Invoice/Cancel`,
        apiVersion: "v1.03",
        status: 1,
        note: creds.fallbackReason,
        data: {
          Irn: irn,
          CancelDate: cancelDate,
          Status: "CNL",
          CnlRsn: cancelReason,
          CnlRem: cancelRemarks,
        },
      },
      "offline_simulator",
    );
  }

  return {
    serverId,
    serverInfo: {
      name: "karta-gst-nic-sandbox-mcp",
      version: "1.0.3",
    },
    get sandboxMode(): McpSandboxMode {
      return currentSandboxMode;
    },
    targetDomain,
    baseUrl,
    allowLiveNetwork,
    getActiveSecretsForRedaction: () => activeSecrets,
    getSimulatedIrn: (irn: string) => irnStore.get(irn.trim().toLowerCase()),

    listTools(): McpToolDefinition[] {
      return GST_SANDBOX_TOOLS.map((t) => ({ ...t, server: serverId }));
    },

    async callTool(
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<McpServerToolResult> {
      const creds = await resolveCredentials();
      switch (toolName) {
        case "gst_lookup_gstin":
          return handleLookupGstin(creds, args);
        case "gst_get_irn_status":
          return handleGetIrnStatus(creds, args);
        case "gst_generate_irn":
          return handleGenerateIrn(creds, args);
        case "gst_cancel_irn":
          return handleCancelIrn(creds, args);
        default:
          return jsonToolResult(
            { status: 0, error: `Unknown GST sandbox tool: "${toolName}".` },
            creds.mode,
            true,
          );
      }
    },
  };
}

export function createGstSandboxServerConfig(
  overrides: Partial<McpServerConfig> = {},
): McpServerConfig {
  return {
    id: overrides.id ?? GST_SANDBOX_SERVER_ID,
    name: overrides.name ?? "GST NIC e-Invoice Sandbox MCP",
    description:
      overrides.description ??
      "Official NIC e-Invoice API sandbox (einv-apisandbox.nic.in) with transparent offline v1.03 simulator fallback.",
    transport: overrides.transport ?? "in_memory",
    args: overrides.args ?? [],
    targetDomain: overrides.targetDomain ?? NIC_GST_SANDBOX_DOMAIN,
    sandboxMode: overrides.sandboxMode ?? "offline_simulator",
    timeoutMs: overrides.timeoutMs ?? 15_000,
    useJobObject: overrides.useJobObject ?? true,
    allowLiveNetwork: overrides.allowLiveNetwork ?? false,
    ...(overrides.command !== undefined ? { command: overrides.command } : {}),
    ...(overrides.cwd !== undefined ? { cwd: overrides.cwd } : {}),
    ...(overrides.env !== undefined ? { env: overrides.env } : {}),
    ...(overrides.url !== undefined ? { url: overrides.url } : {}),
    ...(overrides.headers !== undefined ? { headers: overrides.headers } : {}),
    ...(overrides.vaultHeaders !== undefined
      ? { vaultHeaders: overrides.vaultHeaders }
      : {}),
  };
}

// ============================================================================
// 2. Official API Setu Sandbox MCP Server (`api-setu-sandbox`, §7.2)
// ============================================================================

interface ApiSetuIssuerRecord {
  issuerId: string;
  name: string;
  category: string;
  state: string;
  docTypes: string[];
}

const SIMULATED_API_SETU_ISSUERS: readonly ApiSetuIssuerRecord[] = Object.freeze([
  {
    issuerId: "in.gov.transport",
    name: "Ministry of Road Transport and Highways (Parivahan Sarathi & Vahan)",
    category: "Transport",
    state: "ALL",
    docTypes: ["DRVLC", "RVCER", "FITCER", "INSUR"],
  },
  {
    issuerId: "in.gov.cbse",
    name: "Central Board of Secondary Education (CBSE)",
    category: "Education",
    state: "ALL",
    docTypes: ["SSCER", "HSCER", "MIGCR"],
  },
  {
    issuerId: "in.gov.incometax",
    name: "Income Tax Department, Government of India",
    category: "Finance",
    state: "ALL",
    docTypes: ["PANCR"],
  },
  {
    issuerId: "in.gov.uidai",
    name: "Unique Identification Authority of India (UIDAI)",
    category: "Identity",
    state: "ALL",
    docTypes: ["ADHAR"],
  },
  {
    issuerId: "in.gov.gst",
    name: "Goods and Services Tax Network (GSTN)",
    category: "Taxation",
    state: "ALL",
    docTypes: ["GSTREG"],
  },
  {
    issuerId: "in.gov.mh.transport",
    name: "Transport Department, Maharashtra (Parivahan MH)",
    category: "Transport",
    state: "MH",
    docTypes: ["DRVLC", "RVCER"],
  },
]);

export interface ApiSetuSandboxServerOptions {
  serverId?: string;
  baseUrl?: string;
  targetDomain?: string;
  vaultResolver?: VaultResolver;
  /** Must be explicitly `true` AND domain-bound Vault creds present to call sandbox.api-setu.in. */
  allowLiveNetwork?: boolean;
  fetchImpl?: McpFetchLike;
  timeoutMs?: number;
}

interface ResolvedApiSetuCredentials {
  mode: "live_sandbox" | "offline_simulator";
  clientId?: string;
  apiKey?: string;
  fallbackReason?: string;
}

export interface ApiSetuSandboxMcpServer extends McpServerHandler {
  readonly baseUrl: string;
  readonly allowLiveNetwork: boolean;
}

export const API_SETU_SANDBOX_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  {
    name: "apisetu_list_issuers",
    description:
      "List available DigiLocker / API Setu sandbox certificate issuers and supported docTypes (read-only T0).",
    server: API_SETU_SANDBOX_SERVER_ID,
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional category filter (e.g. Transport, Education)." },
        state: { type: "string", description: "Optional two-letter state code filter (e.g. MH, ALL)." },
      },
    },
  },
  {
    name: "apisetu_verify_dl",
    description:
      "Verify Driving Licence (DRVLC) via API Setu Parivahan Sarathi sandbox OpenAPI v3 (read-only T0).",
    server: API_SETU_SANDBOX_SERVER_ID,
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        dlNo: { type: "string", description: "Driving Licence number (e.g. DL0120190012345)." },
        dob: { type: "string", description: "Date of birth (DD-MM-YYYY or YYYY-MM-DD)." },
        fullName: { type: "string", description: "Optional holder full name." },
      },
      required: ["dlNo", "dob"],
    },
  },
  {
    name: "apisetu_verify_rc",
    description:
      "Verify Vehicle Registration Certificate (RVCER) via API Setu Parivahan Vahan sandbox OpenAPI v3 (read-only T0).",
    server: API_SETU_SANDBOX_SERVER_ID,
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        regNo: { type: "string", description: "Vehicle registration number (e.g. DL01AB1234)." },
        chassisLast5: { type: "string", description: "Optional last 5 characters of chassis number." },
        engineLast5: { type: "string", description: "Optional last 5 characters of engine number." },
      },
      required: ["regNo"],
    },
  },
  {
    name: "apisetu_pull_certificate",
    description:
      "Pull a citizen DigiLocker partner certificate via API Setu OpenAPI v3 (sensitive identity confirmation — requires T3 UI/Telegram approval).",
    server: API_SETU_SANDBOX_SERVER_ID,
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      properties: {
        issuerId: { type: "string", description: "API Setu issuer id (e.g. in.gov.incometax, in.gov.cbse)." },
        docType: { type: "string", description: "Document type code (e.g. PANCR, ADHAR, SSCER, DRVLC)." },
        docNumber: { type: "string", description: "Synthetic sandbox document identifier." },
        fullName: { type: "string", description: "Synthetic holder name." },
        consent: { type: "boolean", description: "Explicit user consent boolean." },
        consentArtifact: {
          type: "object",
          properties: {
            consentId: { type: "string" },
            purpose: { type: "string" },
            userApprovedAt: { type: "string" },
          },
        },
        parameters: { type: "object" },
      },
      required: ["docType"],
    },
  },
]);

/**
 * Creates the official API Setu Sandbox MCP Server (`api-setu-sandbox`).
 * Supports real live HTTP calls to `https://sandbox.api-setu.in` when Vault holds
 * domain-bound `apisetu_client_id` + `apisetu_api_key` with `allowLiveNetwork: true`,
 * and transparently falls back to a faithful API Setu OpenAPI v3 offline simulator
 * explicitly labeled `sandboxMode: "offline_simulator"`.
 */
export function createApiSetuSandboxMcpServer(
  options: ApiSetuSandboxServerOptions = {},
): ApiSetuSandboxMcpServer {
  const serverId = options.serverId ?? API_SETU_SANDBOX_SERVER_ID;
  const baseUrl = (options.baseUrl ?? API_SETU_SANDBOX_BASE_URL).replace(/\/$/, "");
  const targetDomain = options.targetDomain ?? API_SETU_SANDBOX_DOMAIN;
  const allowLiveNetwork = Boolean(options.allowLiveNetwork);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const activeSecrets = new Map<string, string>();
  let currentSandboxMode: McpSandboxMode = "offline_simulator";

  async function resolveCredentials(): Promise<ResolvedApiSetuCredentials> {
    if (!allowLiveNetwork) {
      currentSandboxMode = "offline_simulator";
      return {
        mode: "offline_simulator",
        fallbackReason:
          "allowLiveNetwork is false — running faithful API Setu OpenAPI v3 offline simulator.",
      };
    }
    if (!options.vaultResolver) {
      currentSandboxMode = "offline_simulator";
      return {
        mode: "offline_simulator",
        fallbackReason:
          "No VaultResolver configured — running faithful API Setu OpenAPI v3 offline simulator.",
      };
    }

    const clientIdRes = await resolveVaultSecretForDomain(
      options.vaultResolver,
      API_SETU_SANDBOX_VAULT_KEYS.clientId,
      targetDomain,
    );
    const apiKeyRes = await resolveVaultSecretForDomain(
      options.vaultResolver,
      API_SETU_SANDBOX_VAULT_KEYS.apiKey,
      targetDomain,
    );

    for (const res of [clientIdRes, apiKeyRes]) {
      if (!res.allowed && res.reason === "target_not_allowed") {
        currentSandboxMode = "offline_simulator";
        throw new Error(
          res.error ??
            `Vault domain-binding refused key "${res.key}" for "${targetDomain}".`,
        );
      }
    }

    if (
      clientIdRes.allowed &&
      apiKeyRes.allowed &&
      clientIdRes.value &&
      apiKeyRes.value
    ) {
      activeSecrets.set(API_SETU_SANDBOX_VAULT_KEYS.clientId, clientIdRes.value);
      activeSecrets.set(API_SETU_SANDBOX_VAULT_KEYS.apiKey, apiKeyRes.value);
      currentSandboxMode = "live_sandbox";
      return {
        mode: "live_sandbox",
        clientId: clientIdRes.value,
        apiKey: apiKeyRes.value,
      };
    }

    currentSandboxMode = "offline_simulator";
    return {
      mode: "offline_simulator",
      fallbackReason:
        "API Setu sandbox Vault credentials (apisetu_client_id / apisetu_api_key) not set — running offline simulator.",
    };
  }

  async function callLiveApiSetuEndpoint(
    creds: ResolvedApiSetuCredentials,
    method: "GET" | "POST",
    apiPath: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return callLiveSandboxEndpoint({
      fetchImpl,
      baseUrl,
      apiPath,
      method,
      headers: {
        "X-APISETU-CLIENTID": creds.clientId!,
        "X-APISETU-APIKEY": creds.apiKey!,
      },
      apiVersion: "v3",
      label: "API Setu sandbox",
      timeoutMs,
      activeSecrets,
      body,
    });
  }

  async function handleListIssuers(
    creds: ResolvedApiSetuCredentials,
    args: Record<string, unknown>,
  ): Promise<McpServerToolResult> {
    const category = normalizeStringArg(args, "category").toLowerCase();
    const state = normalizeStringArg(args, "state").toUpperCase();

    if (creds.mode === "live_sandbox") {
      const live = await callLiveApiSetuEndpoint(creds, "GET", "/directory/v1/issuers");
      return jsonToolResult(live, "live_sandbox");
    }

    const issuers = SIMULATED_API_SETU_ISSUERS.filter((item) => {
      if (category && item.category.toLowerCase() !== category) return false;
      if (state && item.state !== state && item.state !== "ALL") return false;
      return true;
    });

    return jsonToolResult(
      {
        endpoint: `${baseUrl}/directory/v1/issuers`,
        apiVersion: "v3",
        note: creds.fallbackReason,
        count: issuers.length,
        issuers,
      },
      "offline_simulator",
    );
  }

  async function handleVerifyDl(
    creds: ResolvedApiSetuCredentials,
    args: Record<string, unknown>,
  ): Promise<McpServerToolResult> {
    const dlRaw = normalizeStringArg(args, "dlNo", "dlno", "dl_no");
    const dlClean = dlRaw.replace(/[\s-]+/g, "").toUpperCase();
    const dob = normalizeStringArg(args, "dob", "DOB");
    const fullName =
      normalizeStringArg(args, "fullName", "name") || "Aarav Sharma (Sandbox)";

    if (!DL_NO_RE.test(dlClean) || !DOB_RE.test(dob)) {
      return jsonToolResult(
        {
          endpoint: `${baseUrl}/certificate/v3/transport/drvlc`,
          error: "invalid_parameters",
          errorDescription:
            "apisetu_verify_dl requires a valid Indian DL number (e.g. DL0120190012345) and dob (DD-MM-YYYY or YYYY-MM-DD).",
        },
        creds.mode,
        true,
      );
    }

    const txnId = randomUUID();
    if (creds.mode === "live_sandbox") {
      const live = await callLiveApiSetuEndpoint(
        creds,
        "POST",
        "/certificate/v3/transport/drvlc",
        {
          txnId,
          format: "json",
          certificateParameters: { dlno: dlClean, DOB: dob, FullName: fullName },
          consentArtifact: {
            consent: {
              consentId: randomUUID(),
              timestamp: new Date().toISOString(),
              purpose: { description: "Driving Licence Verification" },
            },
          },
        },
      );
      return jsonToolResult(live, "live_sandbox");
    }

    const stateCode = dlClean.slice(0, 2);
    const rtoCode = dlClean.slice(0, 4);
    const stateName = RTO_STATE_NAMES[stateCode] ?? "India";

    return jsonToolResult(
      {
        endpoint: `${baseUrl}/certificate/v3/transport/drvlc`,
        apiVersion: "v3",
        txnId,
        status: "VERIFIED",
        note: creds.fallbackReason,
        certificate: {
          issuerId: "in.gov.transport",
          portal: "Parivahan Sarathi",
          docType: "DRVLC",
          dlNo: dlClean,
          holderName: fullName,
          dob,
          rtoCode,
          state: stateName,
          vehicleClasses: ["MCWG", "LMV"],
          validFrom: "2019-06-15",
          validTo: "2039-06-14",
          dlStatus: "ACTIVE",
        },
      },
      "offline_simulator",
    );
  }

  async function handleVerifyRc(
    creds: ResolvedApiSetuCredentials,
    args: Record<string, unknown>,
  ): Promise<McpServerToolResult> {
    const regRaw = normalizeStringArg(args, "regNo", "reg_no", "vehicleNo");
    const regClean = regRaw.replace(/[\s-]+/g, "").toUpperCase();
    const chassisLast5 = normalizeStringArg(args, "chassisLast5") || "12345";
    const engineLast5 = normalizeStringArg(args, "engineLast5") || "67890";

    if (!VEHICLE_REG_RE.test(regClean)) {
      return jsonToolResult(
        {
          endpoint: `${baseUrl}/certificate/v3/transport/rvcer`,
          error: "invalid_parameters",
          errorDescription:
            "apisetu_verify_rc requires a valid Indian vehicle registration number (e.g. DL01AB1234).",
        },
        creds.mode,
        true,
      );
    }

    const txnId = randomUUID();
    if (creds.mode === "live_sandbox") {
      const live = await callLiveApiSetuEndpoint(
        creds,
        "POST",
        "/certificate/v3/transport/rvcer",
        {
          txnId,
          format: "json",
          certificateParameters: {
            reg_no: regClean,
            chasis_no: chassisLast5,
            engine_no: engineLast5,
          },
        },
      );
      return jsonToolResult(live, "live_sandbox");
    }

    const stateCode = regClean.slice(0, 2);
    const rtoCode = regClean.slice(0, 4);
    const stateName = RTO_STATE_NAMES[stateCode] ?? "India";

    return jsonToolResult(
      {
        endpoint: `${baseUrl}/certificate/v3/transport/rvcer`,
        apiVersion: "v3",
        txnId,
        status: "VERIFIED",
        note: creds.fallbackReason,
        certificate: {
          issuerId: "in.gov.transport",
          portal: "Parivahan Vahan",
          docType: "RVCER",
          regNo: regClean,
          rtoCode,
          state: stateName,
          vehicleClass: "LMV (Motor Car)",
          fuelType: "PETROL/CNG",
          makerModel: "MARUTI SUZUKI SWIFT VXI (SANDBOX)",
          registrationDate: "2021-03-10",
          fitnessValidUpto: "2036-03-09",
          insuranceValidUpto: "2027-03-09",
          puccValidUpto: "2027-01-15",
          rcStatus: "ACTIVE",
        },
      },
      "offline_simulator",
    );
  }

  async function handlePullCertificate(
    creds: ResolvedApiSetuCredentials,
    args: Record<string, unknown>,
  ): Promise<McpServerToolResult> {
    const docType = normalizeStringArg(args, "docType", "doc_type").toUpperCase();
    const issuerId =
      normalizeStringArg(args, "issuerId", "issuer_id") ||
      (docType === "PANCR"
        ? "in.gov.incometax"
        : docType === "ADHAR"
          ? "in.gov.uidai"
          : docType === "SSCER" || docType === "HSCER"
            ? "in.gov.cbse"
            : "in.gov.transport");
    const docNumber =
      normalizeStringArg(args, "docNumber", "doc_number") || "SANDBOX-DOC-0001";
    const fullName =
      normalizeStringArg(args, "fullName", "name") || "Sandbox Citizen";
    const consentArtifact =
      args["consentArtifact"] && typeof args["consentArtifact"] === "object"
        ? (args["consentArtifact"] as Record<string, unknown>)
        : undefined;
    const consentId =
      typeof consentArtifact?.["consentId"] === "string" &&
      consentArtifact["consentId"].trim().length > 0
        ? consentArtifact["consentId"].trim()
        : args["consent"] === true
          ? `consent-${randomUUID().slice(0, 8)}`
          : "";

    if (!docType) {
      return jsonToolResult(
        {
          endpoint: `${baseUrl}/certificate/v3/pull`,
          error: "invalid_parameters",
          errorDescription: "apisetu_pull_certificate requires a non-empty docType.",
        },
        creds.mode,
        true,
      );
    }
    if (!consentId) {
      return jsonToolResult(
        {
          endpoint: `${baseUrl}/certificate/v3/pull`,
          error: "consent_required",
          errorDescription:
            "Explicit user consent (consent: true or consentArtifact.consentId) is mandatory for DigiLocker partner certificate pulls.",
        },
        creds.mode,
        true,
      );
    }

    const txnId = randomUUID();
    const issuerSlug = issuerId.split(".").pop()?.toLowerCase() || "digilocker";
    const docSlug = docType.toLowerCase();
    const apiPath = `/certificate/v3/${encodeURIComponent(issuerSlug)}/${encodeURIComponent(docSlug)}`;

    if (creds.mode === "live_sandbox") {
      const live = await callLiveApiSetuEndpoint(creds, "POST", apiPath, {
        txnId,
        format: "pdf",
        certificateParameters: {
          ...(args["parameters"] && typeof args["parameters"] === "object"
            ? (args["parameters"] as Record<string, unknown>)
            : {}),
          docNumber,
          FullName: fullName,
        },
        consentArtifact: {
          consent: {
            consentId,
            timestamp: new Date().toISOString(),
            purpose: {
              description:
                typeof consentArtifact?.["purpose"] === "string"
                  ? consentArtifact["purpose"]
                  : "User-approved DigiLocker certificate pull",
            },
          },
        },
      });
      return jsonToolResult(live, "live_sandbox");
    }

    const digest = createHash("sha256")
      .update(`${issuerId}|${docType}|${docNumber}`)
      .digest("hex")
      .slice(0, 12);

    return jsonToolResult(
      {
        endpoint: `${baseUrl}${apiPath}`,
        apiVersion: "v3",
        txnId,
        status: "ISSUED",
        note: creds.fallbackReason,
        certificate: {
          issuerId,
          docType,
          uri: `${issuerId}-${docType}-${digest}`,
          format: "application/pdf",
          holderName: fullName,
          maskedDocRef: `XXXX-${docNumber.slice(-4)}`,
          consentId,
          issuedAt: new Date().toISOString(),
        },
      },
      "offline_simulator",
    );
  }

  return {
    serverId,
    serverInfo: {
      name: "karta-apisetu-sandbox-mcp",
      version: "3.0.0",
    },
    get sandboxMode(): McpSandboxMode {
      return currentSandboxMode;
    },
    targetDomain,
    baseUrl,
    allowLiveNetwork,
    getActiveSecretsForRedaction: () => activeSecrets,

    listTools(): McpToolDefinition[] {
      return API_SETU_SANDBOX_TOOLS.map((t) => ({ ...t, server: serverId }));
    },

    async callTool(
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<McpServerToolResult> {
      const creds = await resolveCredentials();
      switch (toolName) {
        case "apisetu_list_issuers":
          return handleListIssuers(creds, args);
        case "apisetu_verify_dl":
          return handleVerifyDl(creds, args);
        case "apisetu_verify_rc":
          return handleVerifyRc(creds, args);
        case "apisetu_pull_certificate":
          return handlePullCertificate(creds, args);
        default:
          return jsonToolResult(
            {
              error: "unknown_tool",
              errorDescription: `Unknown API Setu sandbox tool: "${toolName}".`,
            },
            creds.mode,
            true,
          );
      }
    },
  };
}

export function createApiSetuSandboxServerConfig(
  overrides: Partial<McpServerConfig> = {},
): McpServerConfig {
  return {
    id: overrides.id ?? API_SETU_SANDBOX_SERVER_ID,
    name: overrides.name ?? "API Setu Sandbox MCP",
    description:
      overrides.description ??
      "Official API Setu sandbox (sandbox.api-setu.in) for DigiLocker & Parivahan verification APIs with transparent offline OpenAPI v3 simulator fallback.",
    transport: overrides.transport ?? "in_memory",
    args: overrides.args ?? [],
    targetDomain: overrides.targetDomain ?? API_SETU_SANDBOX_DOMAIN,
    sandboxMode: overrides.sandboxMode ?? "offline_simulator",
    timeoutMs: overrides.timeoutMs ?? 15_000,
    useJobObject: overrides.useJobObject ?? true,
    allowLiveNetwork: overrides.allowLiveNetwork ?? false,
    ...(overrides.command !== undefined ? { command: overrides.command } : {}),
    ...(overrides.cwd !== undefined ? { cwd: overrides.cwd } : {}),
    ...(overrides.env !== undefined ? { env: overrides.env } : {}),
    ...(overrides.url !== undefined ? { url: overrides.url } : {}),
    ...(overrides.headers !== undefined ? { headers: overrides.headers } : {}),
    ...(overrides.vaultHeaders !== undefined
      ? { vaultHeaders: overrides.vaultHeaders }
      : {}),
  };
}
