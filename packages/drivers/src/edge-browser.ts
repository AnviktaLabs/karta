import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import {
  RedactedScreenshotResultSchema,
  type ActionExecutionResult,
  type BrowserDriver,
  type BrowserObservation,
  type KartaAction,
  type ObserveOptions,
  type RedactedScreenshotResult,
  type RedactionBox,
  type SiteDriverHints,
  type SiteDriverHintsResolver,
  type StepVerification,
  type StepVerificationResult,
  type TargetSelector,
  type VaultResolver,
} from "@anvikta-labs/karta-shared";
import {
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  executeBrowserAction,
  verifyStep,
} from "./action-executor.js";
import type { DomEvalGlobal } from "./dom-eval-types.js";
import { observePage, type ActiveDomSecrets, type ObservePageOptions } from "./dom-observer.js";
import { NativeRedactor, isNativeAddonAvailable } from "./native-addon.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface BrowserPngRedactor {
  redactPngBboxes(pngBytes: Buffer, bboxes: readonly RedactionBox[]): Buffer;
}

export interface CaptureRedactedScreenshotOptions {
  fullPage?: boolean;
  extraBboxes?: readonly RedactionBox[];
  padding?: number;
}

export interface EdgeRedactedScreenshotResult extends RedactedScreenshotResult {
  /** Raw redacted PNG bytes (identical image to `pngBase64`). */
  png: Buffer;
}

export interface EdgeExecuteOptions {
  /** Explicit T2-approved opt-in allowing `{{vault:key}}` typing into visible non-password fields (§5.2). */
  allowVisibleVaultField?: boolean;
  timeoutMs?: number;
}

export interface EdgeBrowserDriverOptions {
  /**
   * Isolated persistent Karta Edge profile directory.
   * When omitted, an ephemeral directory under os.tmpdir() is created and cleaned up on close().
   */
  profileDir?: string;
  /** Remove the profile directory on close(). Defaults to true for auto-created temp dirs, false for caller-supplied profileDir. */
  cleanupProfileOnClose?: boolean;
  /** Launch Edge headless (default: true). */
  headless?: boolean;
  /** Enable Chromium/Edge OS process sandbox (default: true; prevents Playwright from injecting --no-sandbox). */
  chromiumSandbox?: boolean;
  /** Optional explicit msedge.exe path; when omitted, uses playwright-core `channel: "msedge"`. */
  executablePath?: string;
  /** Default element action timeout in ms (default: 10000). */
  defaultTimeoutMs?: number;
  /** Default navigation timeout in ms (default: 20000). */
  navigationTimeoutMs?: number;
  /** Viewport dimensions (default: 1280x800). */
  viewport?: { width: number; height: number };
  /** Extra Chromium/Edge CLI args. */
  args?: string[];
  /** Active vault secrets to redact from all observations. */
  activeSecrets?: ActiveDomSecrets;
  /** Domain-bound VaultResolver (backed by Rust NativeVault) for `{{vault:key}}` typing. */
  vaultResolver?: VaultResolver;
  /** Optional PNG bbox redactor override (defaults to Rust NativeRedactor). */
  pngRedactor?: BrowserPngRedactor;
  /** Optional explicit path to `karta-native.node` for default NativeRedactor. */
  addonPath?: string;
  /** Default observe() limits. */
  observeDefaults?: ObservePageOptions;
  /** Suppress login-wall handover when session credentials are active. */
  ignoreLoginWall?: boolean;
  /** Optional dynamic URL -> SiteDriverHints resolver supplied by PolicyEngine / SitePolicyRegistry. */
  siteHintsResolver?: SiteDriverHintsResolver;
}

interface DecodedPngHeader {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
}

function readPngHeader(buf: Buffer): DecodedPngHeader {
  if (!Buffer.isBuffer(buf) || buf.length < 33) {
    throw new Error("Invalid PNG buffer: too short.");
  }
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG buffer: bad PNG signature.");
  }
  const ihdrLen = buf.readUInt32BE(8);
  const ihdrType = buf.subarray(12, 16).toString("ascii");
  if (ihdrType !== "IHDR" || ihdrLen < 13) {
    throw new Error("Invalid PNG buffer: missing or malformed IHDR chunk.");
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24]!;
  const colorType = buf[25]!;
  const interlace = buf[28]!;
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}.`);
  }
  return { width, height, bitDepth, colorType, interlace };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-TS PNG pixel decoder (supports 8-bit non-interlaced RGB/RGBA/Grayscale PNGs)
 * used for fail-closed screenshot blackout assertions and tests.
 */
export function decodePngPixels(buf: Buffer): {
  width: number;
  height: number;
  channels: number;
  colorType: number;
  pixels: Uint8Array;
} {
  const header = readPngHeader(buf);
  if (header.bitDepth !== 8 || header.interlace !== 0) {
    throw new Error(
      `Unsupported PNG format for blackout verification (bitDepth=${header.bitDepth}, interlace=${header.interlace}).`,
    );
  }

  let channels: number;
  switch (header.colorType) {
    case 0:
      channels = 1;
      break;
    case 2:
      channels = 3;
      break;
    case 4:
      channels = 2;
      break;
    case 6:
      channels = 4;
      break;
    default:
      throw new Error(`Unsupported PNG colorType=${header.colorType} for blackout verification.`);
  }

  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk "${chunkType}".`);
    }
    if (chunkType === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (chunkType === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (idatChunks.length === 0) {
    throw new Error("Invalid PNG buffer: missing IDAT chunks.");
  }

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = header.width * channels;
  const expectedBytes = header.height * (stride + 1);
  if (inflated.length < expectedBytes) {
    throw new Error(
      `Corrupted PNG IDAT stream: expected at least ${expectedBytes} bytes, got ${inflated.length}.`,
    );
  }

  const pixels = new Uint8Array(header.height * stride);
  for (let y = 0; y < header.height; y += 1) {
    const rowStart = y * (stride + 1);
    const filterType = inflated[rowStart]!;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const rawByte = inflated[rowStart + 1 + x]!;
      const a = x >= channels ? pixels[dstRow + x - channels]! : 0;
      const b = y > 0 ? pixels[prevRow + x]! : 0;
      const c = x >= channels && y > 0 ? pixels[prevRow + x - channels]! : 0;

      let recon: number;
      switch (filterType) {
        case 0:
          recon = rawByte;
          break;
        case 1:
          recon = (rawByte + a) & 0xff;
          break;
        case 2:
          recon = (rawByte + b) & 0xff;
          break;
        case 3:
          recon = (rawByte + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          recon = (rawByte + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new Error(`Invalid PNG scanline filter type ${filterType} at row ${y}.`);
      }
      pixels[dstRow + x] = recon;
    }
  }

  return {
    width: header.width,
    height: header.height,
    channels,
    colorType: header.colorType,
    pixels,
  };
}

/**
 * Pure-TS fail-closed safety assertion verifying that a redacted PNG is valid,
 * preserves image dimensions, and has solid black `(0, 0, 0)` RGB pixels across
 * every clamped positive-area secret bounding box.
 */
export function assertPngBboxesBlackedOut(
  png: Buffer,
  bboxes: readonly RedactionBox[],
  expectedDims?: { width: number; height: number },
): { width: number; height: number } {
  const decoded = decodePngPixels(png);
  if (
    expectedDims &&
    (decoded.width !== expectedDims.width || decoded.height !== expectedDims.height)
  ) {
    throw new Error(
      `Redacted PNG dimension mismatch: expected ${expectedDims.width}x${expectedDims.height}, got ${decoded.width}x${decoded.height}.`,
    );
  }

  for (const box of bboxes) {
    const x0 = Math.max(0, Math.ceil(box.x));
    const y0 = Math.max(0, Math.ceil(box.y));
    const x1 = Math.min(decoded.width, Math.floor(box.x + box.width));
    const y1 = Math.min(decoded.height, Math.floor(box.y + box.height));
    if (x1 <= x0 || y1 <= y0) continue;

    for (let y = y0; y < y1; y += 1) {
      const rowOffset = y * decoded.width * decoded.channels;
      for (let x = x0; x < x1; x += 1) {
        const pxOffset = rowOffset + x * decoded.channels;
        if (decoded.channels === 1 || decoded.channels === 2) {
          const gray = decoded.pixels[pxOffset]!;
          if (gray !== 0) {
            throw new Error(
              `Fail-closed PNG blackout assertion failed at (${x},${y}): expected black pixel (0), got (${gray}).`,
            );
          }
        } else {
          const r = decoded.pixels[pxOffset]!;
          const g = decoded.pixels[pxOffset + 1]!;
          const b = decoded.pixels[pxOffset + 2]!;
          if (r !== 0 || g !== 0 || b !== 0) {
            throw new Error(
              `Fail-closed PNG blackout assertion failed at (${x},${y}): expected RGB(0,0,0), got RGB(${r},${g},${b}).`,
            );
          }
        }
      }
    }
  }

  return { width: decoded.width, height: decoded.height };
}

function normalizeBbox(box: RedactionBox, extraPadding = 0): RedactionBox | undefined {
  const pad = Math.max(0, Math.round((box.padding ?? 0) + extraPadding));
  const x = Math.max(0, Math.floor(box.x) - pad);
  const y = Math.max(0, Math.floor(box.y) - pad);
  const width = Math.ceil(box.width) + pad * 2;
  const height = Math.ceil(box.height) + pad * 2;
  if (!Number.isFinite(x) || !Number.isFinite(y) || width <= 0 || height <= 0) {
    return undefined;
  }
  return {
    x,
    y,
    width,
    height,
    ...(box.label ? { label: box.label } : {}),
  };
}

function deduplicateBboxes(boxes: readonly RedactionBox[]): RedactionBox[] {
  const seen = new Set<string>();
  const out: RedactionBox[] = [];
  for (const box of boxes) {
    const key = `${box.x},${box.y},${box.width},${box.height}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(box);
    }
  }
  return out;
}

function normalizeWinPath(p: string): string {
  return path.resolve(p).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function isSameOrSubpath(candidate: string, forbiddenRoot: string): boolean {
  const normCand = normalizeWinPath(candidate);
  const normRoot = normalizeWinPath(forbiddenRoot);
  if (!normRoot) return false;
  return normCand === normRoot || normCand.startsWith(`${normRoot}\\`);
}

/**
 * Guards against accidentally pointing Playwright at the user's personal Microsoft Edge
 * profile directory (`%LOCALAPPDATA%\Microsoft\Edge`).
 */
export function assertSafeIsolatedProfileDir(profileDir: string): string {
  const trimmed = profileDir.trim();
  if (!trimmed) {
    throw new Error("EdgeBrowserDriver profileDir must not be empty.");
  }
  const resolved = path.resolve(trimmed);

  const localAppData = process.env["LOCALAPPDATA"];
  const userProfile = process.env["USERPROFILE"] ?? os.homedir();
  const forbiddenEdgeDirs = [
    localAppData ? path.join(localAppData, "Microsoft", "Edge") : undefined,
    userProfile ? path.join(userProfile, "AppData", "Local", "Microsoft", "Edge") : undefined,
  ].filter((d): d is string => Boolean(d));

  for (const forbidden of forbiddenEdgeDirs) {
    if (isSameOrSubpath(resolved, forbidden)) {
      throw new Error(
        `Refused to use Edge profile directory "${resolved}": Karta must NEVER touch the user's personal Microsoft Edge profile.`,
      );
    }
  }

  return resolved;
}

async function removeDirectoryWithRetry(dirPath: string): Promise<void> {
  const maxAttempts = 12;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as { code?: string }).code;
      const retryable = code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
      if (!retryable || attempt === maxAttempts) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
}

/**
 * System Microsoft Edge browser driver backed by `playwright-core` (`channel: "msedge"`)
 * with an isolated persistent Karta profile (`launchPersistentContext`).
 * NEVER downloads/uses bundled Chromium and NEVER touches the user's personal Edge profile.
 */
export class EdgeBrowserDriver implements BrowserDriver {
  private readonly options: EdgeBrowserDriverOptions;
  private profileDir: string | undefined;
  private ownsTempProfile = false;
  private cleanupProfileOnClose: boolean;
  private context: BrowserContext | undefined;
  private activePage: Page | undefined;
  private activeSecrets: ActiveDomSecrets | undefined;
  private readonly activeVaultSecrets = new Map<string, string>();
  private vaultResolver: VaultResolver | undefined;
  private siteHintsResolver: SiteDriverHintsResolver | undefined;
  private pngRedactor: BrowserPngRedactor | undefined;
  private secretBboxes: RedactionBox[] = [];
  private lastDomHash: string | undefined;
  private lastUrl: string | undefined;

  constructor(options: EdgeBrowserDriverOptions = {}) {
    this.options = options;
    this.activeSecrets = options.activeSecrets;
    this.vaultResolver = options.vaultResolver;
    this.siteHintsResolver = options.siteHintsResolver;
    this.pngRedactor = options.pngRedactor;
    if (options.profileDir) {
      this.profileDir = assertSafeIsolatedProfileDir(options.profileDir);
      this.ownsTempProfile = false;
      this.cleanupProfileOnClose = options.cleanupProfileOnClose ?? false;
    } else {
      this.ownsTempProfile = true;
      this.cleanupProfileOnClose = options.cleanupProfileOnClose ?? true;
    }
  }

  public isLaunched(): boolean {
    return Boolean(this.context);
  }

  public getProfileDir(): string | undefined {
    return this.profileDir;
  }

  public getContext(): BrowserContext | undefined {
    return this.context;
  }

  public getActivePage(): Page | undefined {
    if (this.activePage && !this.activePage.isClosed()) {
      return this.activePage;
    }
    return undefined;
  }

  public setActiveSecrets(secrets: ActiveDomSecrets | undefined): void {
    this.activeSecrets = secrets;
  }

  /** Configures the domain-bound VaultResolver (backed by Rust NativeVault) for `{{vault:key}}` actions. */
  public setVaultResolver(resolver: VaultResolver | undefined): void {
    this.vaultResolver = resolver;
  }

  /** Configures a dynamic URL -> SiteDriverHints resolver (from SitePolicyRegistry / PolicyEngine). */
  public setSiteHintsResolver(resolver: SiteDriverHintsResolver | undefined): void {
    this.siteHintsResolver = resolver;
  }

  private resolveSiteHints(url?: string, explicit?: SiteDriverHints): SiteDriverHints | undefined {
    if (explicit) return explicit;
    if (!url || !this.siteHintsResolver) return undefined;
    try {
      return this.siteHintsResolver(url);
    } catch {
      return undefined;
    }
  }

  /** Sets key-tagged active vault secrets scrubbed to `[vault:<key>]` in all subsequent observations. */
  public setActiveVaultSecrets(
    entries: Readonly<Record<string, string>> | ReadonlyMap<string, string> | undefined,
  ): void {
    this.activeVaultSecrets.clear();
    if (!entries) return;
    const pairs: Iterable<[string, string]> =
      entries instanceof Map ? entries.entries() : Object.entries(entries);
    for (const [key, value] of pairs) {
      if (typeof value === "string" && value.trim().length >= 3) {
        this.activeVaultSecrets.set(key, value);
      }
    }
  }

  /** Returns tracked bounding boxes of elements into which vault secrets were typed. */
  public getSecretBboxes(): RedactionBox[] {
    return this.secretBboxes.map((box) => ({ ...box }));
  }

  /** Clears tracked secret bounding boxes (e.g. after navigating away or starting a fresh task). */
  public clearSecretBboxes(): void {
    this.secretBboxes = [];
  }

  private recordSecretBbox(box: RedactionBox): void {
    const normalized = normalizeBbox(box);
    if (!normalized) return;
    const exists = this.secretBboxes.some(
      (b) =>
        b.x === normalized.x &&
        b.y === normalized.y &&
        b.width === normalized.width &&
        b.height === normalized.height,
    );
    if (!exists) {
      this.secretBboxes.push(normalized);
    }
  }

  /** Configures a custom PNG bbox redactor (or clears override to use default Rust NativeRedactor). */
  public setPngRedactor(redactor: BrowserPngRedactor | undefined): void {
    this.pngRedactor = redactor;
  }

  private resolvePngRedactor(): BrowserPngRedactor | undefined {
    if (this.pngRedactor) {
      return this.pngRedactor;
    }
    if (isNativeAddonAvailable(this.options.addonPath)) {
      return new NativeRedactor({ addonPath: this.options.addonPath });
    }
    return undefined;
  }

  /**
   * Captures a PNG screenshot of the active Edge page and blacks out all tracked secret
   * bounding boxes plus any live `[data-karta-secret-field="1"]` elements via Rust
   * `NativeRedactor.redactPngBboxes(...)`. Fails closed if redaction cannot run or
   * if pure-TS pixel verification detects any unblacked pixel inside a secret bbox.
   */
  public async captureRedactedScreenshot(
    opts: CaptureRedactedScreenshotOptions = {},
  ): Promise<EdgeRedactedScreenshotResult> {
    const page = await this.ensurePage();
    const fullPage = opts.fullPage ?? false;
    const extraPadding = opts.padding ?? 0;

    const liveTagged = await page
      .evaluate((isFullPage: boolean) => {
        const g = globalThis as unknown as Partial<DomEvalGlobal>;
        if (!g.document) {
          return { dpr: 1, boxes: [] as Array<{ x: number; y: number; width: number; height: number }> };
        }
        const dpr =
          g.window?.devicePixelRatio && g.window.devicePixelRatio > 0
            ? g.window.devicePixelRatio
            : 1;
        const sx = isFullPage ? (g.window?.scrollX ?? 0) : 0;
        const sy = isFullPage ? (g.window?.scrollY ?? 0) : 0;
        const boxes: Array<{ x: number; y: number; width: number; height: number }> = [];
        for (const el of Array.from(g.document.querySelectorAll('[data-karta-secret-field="1"]'))) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            boxes.push({
              x: Math.floor((r.x + sx) * dpr),
              y: Math.floor((r.y + sy) * dpr),
              width: Math.ceil(r.width * dpr),
              height: Math.ceil(r.height * dpr),
            });
          }
        }
        return { dpr, boxes };
      }, fullPage)
      .catch(() => ({ dpr: 1, boxes: [] as RedactionBox[] }));

    const dpr = liveTagged.dpr > 0 ? liveTagged.dpr : 1;
    const scaledTracked: RedactionBox[] = this.secretBboxes.map((box) => ({
      x: Math.floor(box.x * dpr),
      y: Math.floor(box.y * dpr),
      width: Math.ceil(box.width * dpr),
      height: Math.ceil(box.height * dpr),
      padding: box.padding,
      label: box.label,
    }));

    const combinedRaw: RedactionBox[] = [
      ...scaledTracked,
      ...liveTagged.boxes,
      ...(opts.extraBboxes ?? []),
    ];
    const normalizedBoxes = deduplicateBboxes(
      combinedRaw
        .map((box) => normalizeBbox(box, extraPadding))
        .filter((b): b is RedactionBox => Boolean(b)),
    );

    const rawPng = await page.screenshot({ type: "png", fullPage });
    const rawHeader = readPngHeader(rawPng);

    let finalPng = rawPng;
    if (normalizedBoxes.length > 0) {
      const redactor = this.resolvePngRedactor();
      if (!redactor) {
        throw new Error(
          "Fail-closed screenshot refusal: secret bounding boxes exist but Rust NativeRedactor is unavailable.",
        );
      }

      try {
        finalPng = redactor.redactPngBboxes(rawPng, normalizedBoxes);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Fail-closed screenshot refusal: NativeRedactor.redactPngBboxes failed (${msg}).`,
        );
      }

      // Pure-TS safety assertion verifying the output PNG is valid and every secret bbox is solid black (0,0,0).
      assertPngBboxesBlackedOut(finalPng, normalizedBoxes, {
        width: rawHeader.width,
        height: rawHeader.height,
      });
    }

    const parsed = RedactedScreenshotResultSchema.parse({
      pngBase64: finalPng.toString("base64"),
      width: rawHeader.width,
      height: rawHeader.height,
      redactedBoxCount: normalizedBoxes.length,
      redactedBoxes: normalizedBoxes,
      mimeType: "image/png",
      timestamp: new Date().toISOString(),
    });

    return {
      ...parsed,
      png: finalPng,
    };
  }

  private configurePage(page: Page): void {
    const defaultTimeout = this.options.defaultTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    const navTimeout = this.options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
    page.setDefaultTimeout(defaultTimeout);
    page.setDefaultNavigationTimeout(navTimeout);

    page.on("close", () => {
      if (this.activePage === page) {
        const remaining = this.context?.pages().filter((p) => !p.isClosed()) ?? [];
        this.activePage = remaining[remaining.length - 1];
      }
    });
  }

  private async ensurePage(): Promise<Page> {
    if (!this.context) {
      throw new Error("EdgeBrowserDriver is not launched. Call launch() first.");
    }
    if (this.activePage && !this.activePage.isClosed()) {
      return this.activePage;
    }
    const existing = this.context.pages().filter((p) => !p.isClosed());
    const lastExisting = existing[existing.length - 1];
    if (lastExisting) {
      this.activePage = lastExisting;
      return lastExisting;
    }
    const fresh = await this.context.newPage();
    this.configurePage(fresh);
    this.activePage = fresh;
    return fresh;
  }

  public async launch(): Promise<void> {
    if (this.context) {
      await this.ensurePage();
      return;
    }

    if (!this.profileDir) {
      const created = fs.mkdtempSync(path.join(os.tmpdir(), "karta-edge-profile-"));
      this.profileDir = assertSafeIsolatedProfileDir(created);
      this.ownsTempProfile = true;
    } else {
      this.profileDir = assertSafeIsolatedProfileDir(this.profileDir);
      fs.mkdirSync(this.profileDir, { recursive: true });
    }

    const launchArgs = [
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      ...(this.options.args ?? []),
    ];

    try {
      const baseOptions = {
        headless: this.options.headless ?? true,
        chromiumSandbox: this.options.chromiumSandbox ?? true,
        viewport: this.options.viewport ?? { width: 1280, height: 800 },
        acceptDownloads: false,
        args: launchArgs,
      };

      const context = await chromium.launchPersistentContext(
        this.profileDir,
        this.options.executablePath
          ? { ...baseOptions, executablePath: this.options.executablePath }
          : { ...baseOptions, channel: "msedge" },
      );

      this.context = context;
      context.on("page", (newPage) => {
        this.configurePage(newPage);
        this.activePage = newPage;
      });

      const pages = context.pages();
      const firstPage = pages[0] ?? (await context.newPage());
      this.configurePage(firstPage);
      this.activePage = firstPage;
    } catch (error) {
      if (this.ownsTempProfile && this.cleanupProfileOnClose && this.profileDir) {
        await removeDirectoryWithRetry(this.profileDir);
        this.profileDir = undefined;
      }
      throw error;
    }
  }

  public async close(): Promise<void> {
    const ctx = this.context;
    const dirToCleanup = this.cleanupProfileOnClose ? this.profileDir : undefined;

    this.context = undefined;
    this.activePage = undefined;
    this.lastDomHash = undefined;
    this.lastUrl = undefined;
    this.activeVaultSecrets.clear();
    this.secretBboxes = [];

    if (ctx) {
      try {
        await ctx.close();
      } catch {
        // Ignore already-closed context errors during teardown.
      }
    }

    if (dirToCleanup) {
      await removeDirectoryWithRetry(dirToCleanup);
      if (this.ownsTempProfile) {
        this.profileDir = undefined;
      }
    }
  }

  public async currentUrl(): Promise<string> {
    if (!this.context) return "";
    const page = await this.ensurePage();
    return page.url();
  }

  public async observe(opts?: ObserveOptions): Promise<BrowserObservation> {
    const page = await this.ensurePage();
    const buildMergedOpts = (targetPage: Page): ObservePageOptions => {
      const resolvedHints = this.resolveSiteHints(
        targetPage.url(),
        opts?.siteHints ?? this.options.observeDefaults?.siteHints,
      );
      return {
        ...this.options.observeDefaults,
        ...opts,
        activeSecrets: opts?.activeSecrets ?? this.activeSecrets ?? this.options.observeDefaults?.activeSecrets,
        activeVaultSecrets: this.activeVaultSecrets.size > 0 ? this.activeVaultSecrets : undefined,
        ignoreLoginWall: this.options.ignoreLoginWall ?? this.options.observeDefaults?.ignoreLoginWall,
        siteHints: resolvedHints,
        captureScreenshot: async () => (await this.captureRedactedScreenshot()).png,
      };
    };

    let obs: BrowserObservation;
    try {
      obs = await observePage(page, buildMergedOpts(page));
    } catch (error) {
      // Retry once if page was mid-navigation ("Execution context was destroyed").
      const msg = error instanceof Error ? error.message : String(error);
      if (/execution context was destroyed|cannot find context/i.test(msg)) {
        await page.waitForLoadState("domcontentloaded", { timeout: 3_000 }).catch(() => undefined);
        const settledPage = await this.ensurePage();
        obs = await observePage(settledPage, buildMergedOpts(settledPage));
      } else {
        throw error;
      }
    }

    this.lastDomHash = obs.domHash;
    this.lastUrl = obs.url;
    return obs;
  }

  public async execute(
    action: KartaAction,
    resolvedTarget?: TargetSelector,
    execOpts?: EdgeExecuteOptions,
  ): Promise<ActionExecutionResult> {
    const page = await this.ensurePage();
    const currentSiteHints = this.resolveSiteHints(
      page.url(),
      this.options.observeDefaults?.siteHints,
    );

    // Capture baseline URL/hash before mutating actions if none is recorded yet.
    if (
      action.type !== "observe" &&
      action.type !== "handover" &&
      (!this.lastDomHash || this.lastUrl !== page.url())
    ) {
      this.lastUrl = page.url();
      try {
        const pre = await observePage(page, {
          maxElements: this.options.observeDefaults?.maxElements,
          maxTextChars: this.options.observeDefaults?.maxTextChars,
          activeSecrets: this.activeSecrets,
          activeVaultSecrets: this.activeVaultSecrets.size > 0 ? this.activeVaultSecrets : undefined,
          ignoreLoginWall: this.options.ignoreLoginWall,
          siteHints: currentSiteHints,
          assignRefs: false,
        });
        this.lastDomHash = pre.domHash;
        this.lastUrl = pre.url;
      } catch {
        // Non-fatal if page is blank/about:blank or mid-navigation.
      }
    }

    const result = await executeBrowserAction(page, action, {
      resolvedTarget,
      timeoutMs: execOpts?.timeoutMs ?? this.options.defaultTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS,
      navigationTimeoutMs: this.options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
      activeSecrets: this.activeSecrets,
      activeVaultSecrets: this.activeVaultSecrets.size > 0 ? this.activeVaultSecrets : undefined,
      observeDefaults: {
        ...this.options.observeDefaults,
        captureScreenshot: async () => (await this.captureRedactedScreenshot()).png,
      },
      ignoreLoginWall: this.options.ignoreLoginWall,
      siteHints: action.type === "navigate" ? undefined : currentSiteHints,
      siteHintsResolver: this.siteHintsResolver,
      vaultResolver: this.vaultResolver,
      allowVisibleVaultField: execOpts?.allowVisibleVaultField,
      onVaultSecretTyped: (event) => {
        this.activeVaultSecrets.set(event.key, event.value);
        if (event.bbox) {
          this.recordSecretBbox(event.bbox);
        }
      },
    });

    if (result.observation) {
      this.lastDomHash = result.observation.domHash;
      this.lastUrl = result.observation.url;
    }

    return result;
  }

  public async verify(check: StepVerification): Promise<StepVerificationResult> {
    const page = await this.ensurePage();
    return verifyStep(page, check, {
      timeoutMs: check.timeoutMs,
      previousDomHash: this.lastDomHash,
      previousUrl: this.lastUrl,
    });
  }
}
