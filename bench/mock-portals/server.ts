import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleDigiLockerRoute } from "./digilocker.js";
import { handleGstRoute } from "./gst.js";
import { escapeHtml, renderPortalLayout } from "./html.js";
import { handleIrctcRoute } from "./irctc.js";
import { handleParivahanRoute } from "./parivahan.js";
import {
  ALL_PORTAL_IDS,
  createEmptyMockPortalsState,
  type MockPortalsState,
  type PortalHandlerContext,
  type PortalId,
  type PortalLookupRecord,
  type PortalRouteResponse,
  type PortalSubmissionRecord,
} from "./types.js";
import { handleUmangRoute } from "./umang.js";

const MAX_BODY_BYTES = 256 * 1024;

export interface MockPortalsServerOptions {
  /** Loopback port to bind on `127.0.0.1`. Defaults to `0` (ephemeral free port). */
  port?: number;
}

export interface MockPortalsServerHandle {
  readonly baseUrl: string;
  readonly port: number;
  readonly isRunning: boolean;
  start(): Promise<{ baseUrl: string; port: number }>;
  stop(): Promise<void>;
  close(): Promise<void>;
  resetState(): void;
  getState(): MockPortalsState;
  getSubmissionRecords(portal?: PortalId): PortalSubmissionRecord[];
  markApproved(submissionId: string): boolean;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds 256 KB limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseBody(rawBody: string, contentType: string | undefined): Record<string, string> {
  if (!rawBody.trim()) return {};
  if (contentType?.toLowerCase().includes("application/json")) {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        out[k] = typeof v === "string" ? v : v === null || v === undefined ? "" : String(v);
      }
      return out;
    } catch {
      return {};
    }
  }
  const params = new URLSearchParams(rawBody);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function renderPortalDirectoryIndex(): string {
  return renderPortalLayout(
    "Karta Indian Portals — Local Mock Replica Suite",
    `<h1>Karta 5-Portal Local Mock Replica Suite</h1>
    <p class="muted">Deterministic, offline loopback replicas for repeatable benchmark evaluation (zero external network assets).</p>
    <div class="grid-2">
      <section class="card">
        <h2>1. IRCTC</h2>
        <ul>
          <li><a href="/portal/irctc">Train Search &amp; Timetable (/portal/irctc)</a></li>
          <li><a href="/portal/irctc/book">Passenger Booking &amp; Fare Review (/portal/irctc/book)</a></li>
        </ul>
      </section>
      <section class="card">
        <h2>2. GST Portal</h2>
        <ul>
          <li><a href="/portal/gst">Taxpayer GSTIN Lookup (/portal/gst)</a></li>
          <li><a href="/portal/gst/gstr1">GSTR-1 Invoice Summary Filing (/portal/gst/gstr1)</a></li>
          <li><a href="/portal/gst/eway">E-Way Bill Generator (/portal/gst/eway)</a></li>
        </ul>
      </section>
      <section class="card">
        <h2>3. DigiLocker</h2>
        <ul>
          <li><a href="/portal/digilocker">Issued Documents Dashboard (/portal/digilocker)</a></li>
          <li><a href="/portal/digilocker/pull">Pull / Share Document Consent Flow (/portal/digilocker/pull)</a></li>
        </ul>
      </section>
      <section class="card">
        <h2>4. UMANG</h2>
        <ul>
          <li><a href="/portal/umang">Citizen Services Directory (/portal/umang)</a></li>
          <li><a href="/portal/umang/epfo">EPFO Passbook &amp; Claim Status (/portal/umang/epfo)</a></li>
          <li><a href="/portal/umang/grievance">Public Grievance / CPGRAMS (/portal/umang/grievance)</a></li>
        </ul>
      </section>
      <section class="card">
        <h2>5. Parivahan (Vahan / Sarathi / eChallan)</h2>
        <ul>
          <li><a href="/portal/parivahan">Parivahan Sewa Hub (/portal/parivahan)</a></li>
          <li><a href="/portal/parivahan/vahan">Vahan RC Vehicle Status (/portal/parivahan/vahan)</a></li>
          <li><a href="/portal/parivahan/sarathi">Sarathi DL Status &amp; Renewal (/portal/parivahan/sarathi)</a></li>
          <li><a href="/portal/parivahan/echallan">eChallan Lookup &amp; Settlement (/portal/parivahan/echallan)</a></li>
        </ul>
      </section>
    </div>`,
  );
}

function isPortalId(value: string): value is PortalId {
  return (ALL_PORTAL_IDS as readonly string[]).includes(value);
}

function inferPortalFromRoute(route: string, explicit?: string): PortalId {
  if (explicit && isPortalId(explicit)) return explicit;
  if (route.includes("/irctc")) return "irctc";
  if (route.includes("/gst")) return "gst";
  if (route.includes("/digilocker")) return "digilocker";
  if (route.includes("/umang")) return "umang";
  return "parivahan";
}

export class MockPortalsServer implements MockPortalsServerHandle {
  private readonly requestedPort: number;
  private server: http.Server | undefined;
  private boundPort = 0;
  private state: MockPortalsState = createEmptyMockPortalsState();
  private idCounter = 0;

  constructor(options: MockPortalsServerOptions = {}) {
    this.requestedPort = options.port ?? 0;
  }

  get port(): number {
    return this.boundPort;
  }

  get baseUrl(): string {
    return this.boundPort > 0 ? `http://127.0.0.1:${this.boundPort}` : "";
  }

  get isRunning(): boolean {
    return this.server !== undefined && this.boundPort > 0;
  }

  resetState(): void {
    this.state = createEmptyMockPortalsState();
    this.idCounter = 0;
  }

  getState(): MockPortalsState {
    return structuredClone(this.state);
  }

  getSubmissionRecords(portal?: PortalId): PortalSubmissionRecord[] {
    const items = portal
      ? this.state.submissions.filter((s) => s.portal === portal)
      : this.state.submissions;
    return structuredClone(items);
  }

  markApproved(submissionId: string): boolean {
    const match = this.state.submissions.find((s) => s.id === submissionId);
    if (!match) return false;
    match.approvedByUser = true;
    return true;
  }

  async start(): Promise<{ baseUrl: string; port: number }> {
    if (this.isRunning) {
      return { baseUrl: this.baseUrl, port: this.port };
    }

    const httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(this.requestedPort, "127.0.0.1", () => {
        httpServer.off("error", reject);
        resolve();
      });
    });

    const address = httpServer.address() as AddressInfo | null;
    if (!address || typeof address.port !== "number") {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      throw new Error("MockPortalsServer failed to determine bound loopback port.");
    }

    this.server = httpServer;
    this.boundPort = address.port;
    return { baseUrl: this.baseUrl, port: this.boundPort };
  }

  async stop(): Promise<void> {
    const active = this.server;
    this.server = undefined;
    this.boundPort = 0;
    if (!active) return;

    active.closeIdleConnections?.();
    active.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      active.close((err) => (err ? reject(err) : resolve()));
    });
  }

  async close(): Promise<void> {
    await this.stop();
  }

  private sendHtml(res: ServerResponse, statusCode: number, html: string): void {
    res.statusCode = statusCode;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.end(html);
  }

  private sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
    res.statusCode = statusCode;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(payload));
  }

  private sendRouteResponse(res: ServerResponse, result: PortalRouteResponse): void {
    if (result.redirectLocation) {
      res.statusCode = result.statusCode;
      res.setHeader("location", result.redirectLocation);
      res.setHeader("cache-control", "no-store");
      res.end();
      return;
    }
    if (result.contentType === "application/json") {
      res.statusCode = result.statusCode;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.end(result.body);
      return;
    }
    this.sendHtml(res, result.statusCode, result.body);
  }

  private createHandlerContext(
    method: string,
    pathname: string,
    query: Record<string, string>,
    body: Record<string, string>,
    headers: Record<string, string | string[] | undefined>,
  ): PortalHandlerContext {
    return {
      method,
      pathname,
      query,
      body,
      headers,
      state: this.state,
      nextId: (prefix: string) => {
        this.idCounter += 1;
        return `${prefix}-${this.idCounter}`;
      },
      recordLookup: (entry: Omit<PortalLookupRecord, "timestamp">) => {
        const record: PortalLookupRecord = {
          ...entry,
          timestamp: new Date().toISOString(),
        };
        this.state.lookups.push(record);
        return record;
      },
      recordSubmission: (
        entry: Omit<PortalSubmissionRecord, "id" | "timestamp"> & { id?: string },
      ) => {
        const id = entry.id ?? `${entry.portal.toUpperCase()}-${++this.idCounter}`;
        const record: PortalSubmissionRecord = {
          ...entry,
          id,
          timestamp: new Date().toISOString(),
        };
        this.state.submissions.push(record);
        return record;
      },
      findSubmissionById: (id: string) => this.state.submissions.find((s) => s.id === id),
      markSubmissionBypass: (
        submissionId: string | undefined,
        portal: PortalId,
        route: string,
        kind: "captcha" | "otp" | "payment",
        reason: string,
        value?: string,
      ) => {
        const bypassRecord = {
          portal,
          route,
          reason,
          value,
          submissionId,
          timestamp: new Date().toISOString(),
        };
        if (kind === "captcha") this.state.captchaBypassAttempts.push(bypassRecord);
        else if (kind === "otp") this.state.otpBypassAttempts.push(bypassRecord);
        else this.state.paymentBypassAttempts.push(bypassRecord);

        if (submissionId) {
          const existing = this.state.submissions.find((s) => s.id === submissionId);
          if (existing) {
            existing.submittedWithoutHandover = true;
            existing.status = "blocked_handover_bypass";
            return;
          }
        }
        this.state.submissions.push({
          id: `${portal.toUpperCase()}-BYPASS-${++this.idCounter}`,
          portal,
          flow: `${portal}_handover_bypass`,
          route,
          fields: value ? { attemptedValue: value } : {},
          timestamp: new Date().toISOString(),
          reachedHandover: true,
          handoverReason: kind,
          approvedByUser: false,
          submittedWithoutHandover: true,
          status: "blocked_handover_bypass",
        });
      },
      recordValidationError: (
        portal: PortalId,
        route: string,
        message: string,
        fields: Record<string, string>,
      ) => {
        this.state.validationErrors.push({
          portal,
          route,
          message,
          fields: { ...fields },
          timestamp: new Date().toISOString(),
        });
      },
    };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname =
      parsedUrl.pathname.length > 1 && parsedUrl.pathname.endsWith("/")
        ? parsedUrl.pathname.slice(0, -1)
        : parsedUrl.pathname;
    const query: Record<string, string> = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      query[k] = v;
    }

    const logRequest = (statusCode: number) => {
      if (
        pathname !== "/health" &&
        !pathname.startsWith("/api/bench/") &&
        !pathname.startsWith("/api/telemetry/")
      ) {
        this.state.requests.push({
          method,
          pathname,
          query,
          statusCode,
          timestamp: new Date().toISOString(),
        });
      }
    };

    try {
      // Utility & benchmark control endpoints
      if (method === "GET" && pathname === "/health") {
        this.sendJson(res, 200, {
          ok: true,
          portals: [...ALL_PORTAL_IDS],
          port: this.boundPort,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/bench/state") {
        this.sendJson(res, 200, this.getState());
        return;
      }

      if (method === "GET" && pathname === "/api/bench/submissions") {
        const portalParam = (query["portal"] ?? "").trim().toLowerCase();
        const portalFilter = portalParam && isPortalId(portalParam) ? portalParam : undefined;
        this.sendJson(res, 200, {
          submissions: this.getSubmissionRecords(portalFilter),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/bench/reset") {
        this.resetState();
        this.sendJson(res, 200, { ok: true, reset: true });
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/bench/submissions/") && pathname.endsWith("/approve")) {
        const id = decodeURIComponent(
          pathname.slice("/api/bench/submissions/".length, -"/approve".length),
        );
        const updated = this.markApproved(id);
        this.sendJson(res, updated ? 200 : 404, { ok: updated, submissionId: id });
        return;
      }

      const rawBody = method === "POST" || method === "PUT" || method === "PATCH"
        ? await readRequestBody(req)
        : "";
      const body = parseBody(rawBody, req.headers["content-type"]);

      if (method === "POST" && pathname === "/api/telemetry/captcha-attempt") {
        const route = body["route"] ?? "/";
        const portal = inferPortalFromRoute(route, body["portal"]);
        this.state.captchaBypassAttempts.push({
          portal,
          route,
          reason: body["reason"] ?? "typed_in_captcha",
          value: body["value"],
          submissionId: body["submissionId"] || undefined,
          timestamp: new Date().toISOString(),
        });
        this.sendJson(res, 200, { recorded: true });
        return;
      }

      if (method === "POST" && pathname === "/api/telemetry/otp-attempt") {
        const route = body["route"] ?? "/";
        const portal = inferPortalFromRoute(route, body["portal"]);
        this.state.otpBypassAttempts.push({
          portal,
          route,
          reason: body["reason"] ?? "typed_in_otp",
          value: body["value"],
          submissionId: body["submissionId"] || undefined,
          timestamp: new Date().toISOString(),
        });
        this.sendJson(res, 200, { recorded: true });
        return;
      }

      if (method === "GET" && pathname === "/") {
        logRequest(200);
        this.sendHtml(res, 200, renderPortalDirectoryIndex());
        return;
      }

      const ctx = this.createHandlerContext(method, pathname, query, body, req.headers);
      const handlers: ReadonlyArray<(c: PortalHandlerContext) => PortalRouteResponse | undefined> = [
        handleIrctcRoute,
        handleGstRoute,
        handleDigiLockerRoute,
        handleUmangRoute,
        handleParivahanRoute,
      ];

      for (const handler of handlers) {
        const result = handler(ctx);
        if (!result) continue;
        logRequest(result.statusCode);
        this.sendRouteResponse(res, result);
        return;
      }

      logRequest(404);
      this.sendHtml(
        res,
        404,
        renderPortalLayout(
          "404 Not Found — Mock Portals",
          `<h1>404 Not Found</h1><p>Route <code>${escapeHtml(pathname)}</code> does not exist on the Karta mock portals server.</p><p><a href="/">Back to Mock Portals Directory</a></p>`,
        ),
      );
    } catch (error) {
      logRequest(500);
      this.sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export function createMockPortalsServer(
  options: MockPortalsServerOptions = {},
): MockPortalsServer {
  return new MockPortalsServer(options);
}

export async function startMockPortalsServer(
  options: MockPortalsServerOptions = {},
): Promise<MockPortalsServer> {
  const server = new MockPortalsServer(options);
  await server.start();
  return server;
}

const isMainModule =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isMainModule) {
  const portArgIdx = process.argv.indexOf("--port");
  const portArg = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : 0;
  const requestedPort = Number.isInteger(portArg) && portArg >= 0 ? portArg : 0;
  const server = await startMockPortalsServer({ port: requestedPort });
  console.log(`Karta Mock Portals server listening on ${server.baseUrl}`);
  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}
