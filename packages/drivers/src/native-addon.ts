import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_VAULT_NAMESPACE,
  PipeDaclVerificationResultSchema,
  RedactedTextResultSchema,
  RedactionBoxSchema,
  SandboxRunOptionsSchema,
  SandboxRunResultSchema,
  VaultEntryMetaSchema,
  VaultSecretResolutionResultSchema,
  formatVaultTargetBinding,
  parseVaultTargetBinding,
  type PipeDaclVerificationResult,
  type RedactedTextResult,
  type RedactionBox,
  type SandboxRunOptions,
  type SandboxRunResult,
  type VaultEntryMeta,
  type VaultResolver,
  type VaultSecretResolutionResult,
  type VaultTargetBinding,
} from "@anvikta-labs/karta-shared";

// ============================================================================
// Raw napi-rs Addon Interface & Loader
// ============================================================================

export interface RawNativeAddon {
  [key: string]: unknown;
}

const moduleRequire = createRequire(import.meta.url);
const addonCache = new Map<string, RawNativeAddon>();
let testingAddonOverride: RawNativeAddon | null = null;

function findWorkspaceRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    const hasCargo = fs.existsSync(path.join(current, "Cargo.toml"));
    const hasNative = fs.existsSync(path.join(current, "native", "addon"));
    if (hasCargo && hasNative) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function getAddonSearchCandidates(explicitPath?: string): string[] {
  const candidates: string[] = [];

  const pushUnique = (candidate?: string | null) => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (!candidates.includes(resolved)) {
      candidates.push(resolved);
    }
  };

  pushUnique(explicitPath);
  pushUnique(process.env["KARTA_NATIVE_ADDON_PATH"]);

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const roots = [
    findWorkspaceRoot(moduleDir),
    findWorkspaceRoot(process.cwd()),
    path.resolve(moduleDir, "..", "..", ".."),
    process.cwd(),
  ];

  const seenRoots = new Set<string>();
  for (const root of roots) {
    if (!root) continue;
    const norm = path.resolve(root);
    if (seenRoots.has(norm)) continue;
    seenRoots.add(norm);

    pushUnique(path.join(norm, "native", "addon", "karta-native.node"));
    pushUnique(path.join(norm, "target", "release", "karta_native_addon.dll"));
    pushUnique(path.join(norm, "target", "debug", "karta_native_addon.dll"));
    pushUnique(path.join(norm, "karta", "native", "addon", "karta-native.node"));
    pushUnique(
      path.join(norm, "karta", "target", "release", "karta_native_addon.dll"),
    );
    pushUnique(
      path.join(norm, "karta", "target", "debug", "karta_native_addon.dll"),
    );
  }

  return candidates;
}

/**
 * Resolves the filesystem path to `karta-native.node` (or the compiled
 * `karta_native_addon.dll` if a `.node` copy does not exist yet).
 *
 * Strictly preserves priority order: explicit path -> `KARTA_NATIVE_ADDON_PATH`
 * -> `native/addon/karta-native.node` -> `target/release/karta_native_addon.dll`
 * -> `target/debug/karta_native_addon.dll`.
 * (Never lets a `target/debug` DLL compiled with `--no-default-features` for
 * `karta-native-host` shadow the N-API `native/addon/karta-native.node`!)
 */
export function resolveNativeAddonPath(explicitPath?: string): string {
  const candidates = getAddonSearchCandidates(explicitPath);
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      if (fs.statSync(filePath).isFile()) {
        return filePath;
      }
    } catch {
      // Ignore unreadable candidate and continue searching.
    }
  }

  throw new Error(
    `Could not locate Karta native addon (karta-native.node / karta_native_addon.dll). Checked: ${candidates.join(", ")}`,
  );
}

/**
 * Copies a `.dll` to a content-hashed `.node` file in `os.tmpdir()` so Node's
 * `dlopen` accepts it without Windows file-locking collisions across rebuilds
 * or parallel Vitest workers.
 */
function ensureLoadableNodeBinaryPath(sourcePath: string): string {
  if (sourcePath.toLowerCase().endsWith(".node")) {
    return sourcePath;
  }

  const bytes = fs.readFileSync(sourcePath);
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const cacheDir = path.join(os.tmpdir(), "karta-native-addon-cache");
  fs.mkdirSync(cacheDir, { recursive: true });

  const targetPath = path.join(cacheDir, `karta-native-${hash}.node`);
  if (fs.existsSync(targetPath)) {
    const stat = fs.statSync(targetPath);
    if (stat.size === bytes.length) {
      return targetPath;
    }
  }

  const tmpPath = path.join(
    cacheDir,
    `karta-native-${hash}-${process.pid}-${Date.now()}.tmp.node`,
  );
  try {
    fs.writeFileSync(tmpPath, bytes);
    try {
      fs.renameSync(tmpPath, targetPath);
    } catch {
      // Another worker may have materialized the identical hashed file first.
      if (fs.existsSync(targetPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Best-effort temp cleanup.
        }
        return targetPath;
      }
      return tmpPath;
    }
    return targetPath;
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw error;
  }
}

/**
 * Loads and caches the Rust napi-rs addon (`karta-native.node`).
 * Tries existing candidates in priority order so a non-NAPI `.dll` built by
 * workspace `--no-default-features` cannot break loading when `karta-native.node`
 * is present.
 */
export function loadNativeAddon(explicitPath?: string): RawNativeAddon {
  if (testingAddonOverride && !explicitPath) {
    return testingAddonOverride;
  }

  const candidates = explicitPath
    ? [path.resolve(explicitPath.trim())]
    : getAddonSearchCandidates(undefined);

  const existing: string[] = [];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      if (fs.statSync(candidate).isFile()) {
        existing.push(candidate);
      }
    } catch {
      // Skip unreadable file.
    }
  }

  if (existing.length === 0) {
    throw new Error(
      `Could not locate Karta native addon (karta-native.node / karta_native_addon.dll). Checked: ${candidates.join(", ")}`,
    );
  }

  const errors: string[] = [];
  for (const resolvedSource of existing) {
    try {
      const stat = fs.statSync(resolvedSource);
      const cacheKey = `${resolvedSource}:${stat.mtimeMs}:${stat.size}`;
      const cached = addonCache.get(cacheKey);
      if (cached) {
        return cached;
      }

      const loadablePath = ensureLoadableNodeBinaryPath(resolvedSource);
      const loaded = moduleRequire(loadablePath) as RawNativeAddon;
      if (!loaded || typeof loaded !== "object") {
        throw new Error(
          `Loaded native addon from "${loadablePath}" did not export an object.`,
        );
      }

      addonCache.set(cacheKey, loaded);
      return loaded;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      errors.push(`${resolvedSource}: ${msg}`);
    }
  }

  throw new Error(
    `Failed to load Karta native addon from all candidates:\n${errors.join("\n")}`,
  );
}

/**
 * Returns true if the Rust native addon can be resolved and loaded cleanly.
 */
export function isNativeAddonAvailable(explicitPath?: string): boolean {
  try {
    loadNativeAddon(explicitPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Clears the cached addon map (for tests).
 */
export function resetNativeAddonCache(): void {
  addonCache.clear();
  testingAddonOverride = null;
}

/**
 * Overrides the loaded addon with a mock implementation (strictly for unit tests).
 */
export function setNativeAddonForTesting(addon: RawNativeAddon | null): void {
  testingAddonOverride = addon;
}

function getAddonFn<T extends (...args: never[]) => unknown>(
  addon: RawNativeAddon,
  names: readonly string[],
): T {
  for (const name of names) {
    const candidate = addon[name];
    if (typeof candidate === "function") {
      return candidate as T;
    }
  }
  throw new Error(
    `Native addon is missing expected export (tried: ${names.join(", ")}). Available exports: ${Object.keys(addon).sort().join(", ")}`,
  );
}

function hasAddonFn(addon: RawNativeAddon, names: readonly string[]): boolean {
  return names.some((name) => typeof addon[name] === "function");
}

function normalizeNamespace(namespace?: string): string {
  const raw = (namespace ?? DEFAULT_VAULT_NAMESPACE).trim();
  if (!raw) {
    return DEFAULT_VAULT_NAMESPACE;
  }
  return raw.endsWith("/") ? raw : `${raw}/`;
}

function sanitizeErrorMessage(message: string, secretValues: readonly string[]): string {
  let safe = message;
  for (const secret of secretValues) {
    if (secret && secret.length >= 2) {
      safe = safe.split(secret).join("[vault:redacted]");
    }
  }
  return safe;
}

// ============================================================================
// NativeVault (Windows Credential Manager + DPAPI + Domain/App Binding)
// ============================================================================

export interface NativeVaultOptions {
  namespace?: string;
  addonPath?: string;
  addon?: RawNativeAddon;
}

interface RawVaultEntryMeta {
  key: string;
  kind?: string;
  allowedTargets?: string[];
  allowed_targets?: string[];
  createdAt?: string;
  created_at?: string;
  updatedAt?: string;
  updated_at?: string;
  namespace?: string;
}

interface RawVaultResolutionResult {
  allowed?: boolean;
  ok?: boolean;
  key?: string;
  target?: string;
  value?: string | null;
  secret?: string | null;
  matchedBinding?: string | null;
  matched_binding?: string | null;
  reason?: string | null;
  error?: string | null;
}

function parseRawEntryMeta(
  raw: RawVaultEntryMeta,
  namespace: string,
): VaultEntryMeta {
  const allowedTargets = raw.allowedTargets ?? raw.allowed_targets ?? [];
  const bindings: VaultTargetBinding[] = [];
  for (const item of allowedTargets) {
    try {
      bindings.push(parseVaultTargetBinding(item));
    } catch {
      // Preserve raw allowedTargets even if custom pattern cannot be classified.
    }
  }

  return VaultEntryMetaSchema.parse({
    key: raw.key,
    kind: raw.kind === "api_key" ? "api_key" : "secret",
    allowedTargets,
    bindings,
    createdAt: raw.createdAt ?? raw.created_at ?? undefined,
    updatedAt: raw.updatedAt ?? raw.updated_at ?? undefined,
    namespace: raw.namespace ?? namespace,
  });
}

function inferFailureReason(
  rawReason?: string | null,
  errorText?: string | null,
): VaultSecretResolutionResult["reason"] {
  if (
    rawReason === "not_found" ||
    rawReason === "target_not_allowed" ||
    rawReason === "invalid_target" ||
    rawReason === "invalid_binding" ||
    rawReason === "vault_unavailable" ||
    rawReason === "decryption_failed"
  ) {
    return rawReason;
  }
  const msg = (errorText ?? "").toLowerCase();
  if (msg.includes("not found") || msg.includes("missing")) {
    return "not_found";
  }
  if (
    msg.includes("not allowed") ||
    msg.includes("not bound") ||
    msg.includes("denied") ||
    msg.includes("refused") ||
    msg.includes("mismatch") ||
    msg.includes("allowlist")
  ) {
    return "target_not_allowed";
  }
  if (msg.includes("invalid target") || msg.includes("invalid url")) {
    return "invalid_target";
  }
  if (msg.includes("binding") || msg.includes("wildcard")) {
    return "invalid_binding";
  }
  if (msg.includes("decrypt") || msg.includes("dpapi")) {
    return "decryption_failed";
  }
  return "target_not_allowed";
}

/**
 * Typed wrapper around the Rust DPAPI + Windows Credential Manager vault in
 * `karta-native.node`. Implements `VaultResolver` for browser, desktop, and
 * brain layers.
 */
export class NativeVault implements VaultResolver {
  readonly namespace: string;
  private readonly addonPath?: string;
  private readonly injectedAddon?: RawNativeAddon;

  constructor(options?: string | NativeVaultOptions) {
    if (typeof options === "string") {
      this.namespace = normalizeNamespace(options);
    } else {
      this.namespace = normalizeNamespace(options?.namespace);
      this.addonPath = options?.addonPath;
      this.injectedAddon = options?.addon;
    }
  }

  private getAddon(): RawNativeAddon {
    return this.injectedAddon ?? loadNativeAddon(this.addonPath);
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

    const addon = this.getAddon();
    const fn = getAddonFn<
      (namespace: string, key: string, value: string, allowedTargets: string[]) => void
    >(addon, ["vaultSetSecret", "setSecret"]);

    try {
      fn(this.namespace, cleanKey, value, targets);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(sanitizeErrorMessage(msg, [value]));
    }
  }

  deleteSecret(key: string): boolean {
    const cleanKey = key.trim();
    if (!cleanKey) return false;
    const addon = this.getAddon();
    const fn = getAddonFn<(namespace: string, key: string) => boolean>(addon, [
      "vaultDeleteSecret",
      "deleteSecret",
    ]);
    return Boolean(fn(this.namespace, cleanKey));
  }

  listEntries(): VaultEntryMeta[] {
    const addon = this.getAddon();
    const fn = getAddonFn<(namespace: string) => RawVaultEntryMeta[]>(addon, [
      "vaultListEntries",
      "listEntries",
    ]);
    const rows = fn(this.namespace) ?? [];
    return rows.map((row) => parseRawEntryMeta(row, this.namespace));
  }

  resolveForTarget(key: string, target: string): VaultSecretResolutionResult {
    const cleanKey = key.trim();
    const cleanTarget = target.trim();
    if (!cleanKey || !cleanTarget) {
      return VaultSecretResolutionResultSchema.parse({
        allowed: false,
        key: cleanKey || "unknown",
        target: cleanTarget || "unknown",
        reason: "invalid_target",
        error: "Vault key and target must both be non-empty.",
      });
    }

    const addon = this.getAddon();
    const fn = getAddonFn<
      (
        namespace: string,
        key: string,
        target: string,
      ) => string | RawVaultResolutionResult | null | undefined
    >(addon, ["vaultResolveForTarget", "resolveForTarget"]);

    try {
      const raw = fn(this.namespace, cleanKey, cleanTarget);
      if (typeof raw === "string") {
        return VaultSecretResolutionResultSchema.parse({
          allowed: true,
          key: cleanKey,
          target: cleanTarget,
          value: raw,
        });
      }
      if (raw && typeof raw === "object") {
        const allowed = Boolean(raw.allowed ?? raw.ok);
        const value = raw.value ?? raw.secret ?? undefined;
        if (allowed && typeof value === "string") {
          return VaultSecretResolutionResultSchema.parse({
            allowed: true,
            key: raw.key ?? cleanKey,
            target: raw.target ?? cleanTarget,
            value,
            matchedBinding:
              raw.matchedBinding ?? raw.matched_binding ?? undefined,
          });
        }
        const errMsg =
          raw.error ??
          `Vault key '${cleanKey}' is not bound to target '${cleanTarget}'.`;
        return VaultSecretResolutionResultSchema.parse({
          allowed: false,
          key: raw.key ?? cleanKey,
          target: raw.target ?? cleanTarget,
          reason: inferFailureReason(raw.reason, errMsg),
          error: errMsg,
        });
      }

      return VaultSecretResolutionResultSchema.parse({
        allowed: false,
        key: cleanKey,
        target: cleanTarget,
        reason: "not_found",
        error: `Vault key '${cleanKey}' was not found.`,
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      return VaultSecretResolutionResultSchema.parse({
        allowed: false,
        key: cleanKey,
        target: cleanTarget,
        reason: inferFailureReason(null, errMsg),
        error: errMsg,
      });
    }
  }

  setApiKey(provider: string, apiKey: string): void {
    const cleanProvider = provider.trim().toLowerCase();
    const cleanKey = apiKey.trim();
    if (!cleanProvider) {
      throw new Error("Provider name must not be empty.");
    }
    if (!cleanKey) {
      throw new Error(`API key for provider "${cleanProvider}" must not be empty.`);
    }
    const addon = this.getAddon();
    const fn = getAddonFn<
      (namespace: string, provider: string, apiKey: string) => void
    >(addon, ["vaultSetApiKey", "setApiKey"]);
    try {
      fn(this.namespace, cleanProvider, cleanKey);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(sanitizeErrorMessage(msg, [cleanKey]));
    }
  }

  getApiKey(provider: string): string | null {
    const cleanProvider = provider.trim().toLowerCase();
    if (!cleanProvider) return null;
    const addon = this.getAddon();
    const fn = getAddonFn<
      (namespace: string, provider: string) => string | null | undefined
    >(addon, ["vaultGetApiKey", "getApiKey"]);
    try {
      const value = fn(this.namespace, cleanProvider);
      return typeof value === "string" && value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  deleteApiKey(provider: string): boolean {
    const cleanProvider = provider.trim().toLowerCase();
    if (!cleanProvider) return false;
    const addon = this.getAddon();
    const fn = getAddonFn<(namespace: string, provider: string) => boolean>(
      addon,
      ["vaultDeleteApiKey", "deleteApiKey"],
    );
    return Boolean(fn(this.namespace, cleanProvider));
  }

  hasKey(key: string): boolean {
    const cleanKey = key.trim();
    if (!cleanKey) return false;
    const addon = this.getAddon();
    if (hasAddonFn(addon, ["vaultHasKey", "hasKey"])) {
      const fn = getAddonFn<(namespace: string, key: string) => boolean>(addon, [
        "vaultHasKey",
        "hasKey",
      ]);
      return Boolean(fn(this.namespace, cleanKey));
    }
    return this.listEntries().some(
      (entry) =>
        entry.key === cleanKey ||
        (entry.kind === "api_key" && entry.key === cleanKey.toLowerCase()),
    );
  }

  listApiKeyProviders(): string[] {
    return this.listEntries()
      .filter((entry) => entry.kind === "api_key")
      .map((entry) => entry.key)
      .sort();
  }

  /**
   * Deletes all entries in this isolated namespace (for test/eval teardown).
   * Refuses to wipe the default production `"karta/vault/"` namespace unless
   * `allowDefaultNamespace: true` is explicitly passed.
   */
  clearNamespace(options?: { allowDefaultNamespace?: boolean }): number {
    const nsLower = this.namespace.toLowerCase();
    const defaultLower = DEFAULT_VAULT_NAMESPACE.toLowerCase();
    const overlapsDefault =
      defaultLower.startsWith(nsLower) || nsLower.startsWith(defaultLower);
    if (overlapsDefault && !options?.allowDefaultNamespace) {
      throw new Error(
        `Refused to clear vault namespace "${this.namespace}" because it overlaps default namespace "${DEFAULT_VAULT_NAMESPACE}" without explicit allowDefaultNamespace: true.`,
      );
    }

    const addon = this.getAddon();
    if (hasAddonFn(addon, ["vaultPurgeNamespace", "purgeNamespace"])) {
      const fn = getAddonFn<(namespace: string) => number>(addon, [
        "vaultPurgeNamespace",
        "purgeNamespace",
      ]);
      return Number(fn(this.namespace));
    }

    const entries = this.listEntries();
    let deleted = 0;
    for (const entry of entries) {
      const removed =
        entry.kind === "api_key"
          ? this.deleteApiKey(entry.key)
          : this.deleteSecret(entry.key);
      if (removed) deleted += 1;
    }
    return deleted;
  }
}

// ============================================================================
// NativeRedactor (Text & PNG Bounding-Box Blackout Redaction)
// ============================================================================

export type SecretInputMap =
  | Record<string, string>
  | Map<string, string>
  | ReadonlyArray<{ key: string; value: string } | readonly [string, string]>;

function normalizeSecretPairs(
  secrets: SecretInputMap,
): Array<{ key: string; value: string }> {
  const pairs: Array<{ key: string; value: string }> = [];
  if (secrets instanceof Map) {
    for (const [key, value] of secrets.entries()) {
      if (key && value) pairs.push({ key, value });
    }
  } else if (Array.isArray(secrets)) {
    for (const item of secrets) {
      if (Array.isArray(item)) {
        const [key, value] = item;
        if (key && value) pairs.push({ key, value });
      } else if (item && typeof item === "object" && "key" in item && "value" in item) {
        if (item.key && item.value) {
          pairs.push({ key: item.key, value: item.value });
        }
      }
    }
  } else {
    for (const [key, value] of Object.entries(secrets)) {
      if (key && value) pairs.push({ key, value });
    }
  }
  return pairs;
}

interface RawRedactTextResult {
  text?: string;
  redactedText?: string;
  redacted_text?: string;
  redactedCount?: number;
  redacted_count?: number;
  count?: number;
  matchedKeys?: string[];
  matched_keys?: string[];
}

export class NativeRedactor {
  private readonly addonPath?: string;
  private readonly injectedAddon?: RawNativeAddon;

  constructor(options?: { addonPath?: string; addon?: RawNativeAddon }) {
    this.addonPath = options?.addonPath;
    this.injectedAddon = options?.addon;
  }

  private getAddon(): RawNativeAddon {
    return this.injectedAddon ?? loadNativeAddon(this.addonPath);
  }

  redactText(text: string, secrets: SecretInputMap): RedactedTextResult {
    const pairs = normalizeSecretPairs(secrets);
    if (!text || pairs.length === 0) {
      return RedactedTextResultSchema.parse({
        text,
        redactedCount: 0,
        matchedKeys: [],
      });
    }

    const addon = this.getAddon();
    const fn = getAddonFn<
      (
        text: string,
        secrets: Array<{ key: string; value: string }>,
      ) => RawRedactTextResult
    >(addon, ["redactText", "redact_text"]);

    const raw = fn(text, pairs);
    const outputText = raw.text ?? raw.redactedText ?? raw.redacted_text ?? text;
    const redactedCount =
      raw.redactedCount ?? raw.redacted_count ?? raw.count ?? 0;
    const matchedKeys = raw.matchedKeys ?? raw.matched_keys ?? [];

    return RedactedTextResultSchema.parse({
      text: outputText,
      redactedCount,
      matchedKeys,
    });
  }

  redactPngBboxes(
    pngBytes: Buffer | Uint8Array,
    bboxes: readonly RedactionBox[],
  ): Buffer {
    const inputBuffer = Buffer.isBuffer(pngBytes)
      ? pngBytes
      : Buffer.from(pngBytes);
    const parsedBoxes = bboxes.map((box) => RedactionBoxSchema.parse(box));
    if (parsedBoxes.length === 0) {
      return Buffer.from(inputBuffer);
    }

    const addon = this.getAddon();
    const fn = getAddonFn<
      (
        png: Buffer,
        boxes: Array<{
          x: number;
          y: number;
          width: number;
          height: number;
          padding?: number;
        }>,
      ) => Buffer | Uint8Array
    >(addon, ["redactPngBboxes", "redact_png_bboxes"]);

    const normalizedBoxes = parsedBoxes.map((b) => ({
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
      ...(b.padding !== undefined ? { padding: Math.round(b.padding) } : {}),
    }));

    const out = fn(inputBuffer, normalizedBoxes);
    return Buffer.isBuffer(out) ? out : Buffer.from(out);
  }

  static redactText(
    text: string,
    secrets: SecretInputMap,
    addonPath?: string,
  ): RedactedTextResult {
    return new NativeRedactor({ addonPath }).redactText(text, secrets);
  }

  static redactPngBboxes(
    pngBytes: Buffer | Uint8Array,
    bboxes: readonly RedactionBox[],
    addonPath?: string,
  ): Buffer {
    return new NativeRedactor({ addonPath }).redactPngBboxes(pngBytes, bboxes);
  }
}

// ============================================================================
// NativeJobObject (Win32 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)
// ============================================================================

interface RawJobObjectClassInstance {
  assignPid?(pid: number): void;
  terminate?(exitCode?: number): void;
  close?(): void;
}

export class NativeJobObject {
  private readonly addon: RawNativeAddon;
  private handleId: number | null = null;
  private nativeInstance: RawJobObjectClassInstance | null = null;
  private closed = false;

  constructor(options?: { addonPath?: string; addon?: RawNativeAddon }) {
    this.addon = options?.addon ?? loadNativeAddon(options?.addonPath);
    this.initHandle();
  }

  static create(options?: {
    addonPath?: string;
    addon?: RawNativeAddon;
  }): NativeJobObject {
    return new NativeJobObject(options);
  }

  private initHandle(): void {
    const Ctor = this.addon["JobObjectHandle"] ?? this.addon["NativeJobObject"];
    if (typeof Ctor === "function") {
      try {
        this.nativeInstance = new (Ctor as new () => RawJobObjectClassInstance)();
        return;
      } catch {
        // Fall back to function-based API if class constructor differs.
      }
    }

    const createFn = getAddonFn<() => number>(this.addon, [
      "jobCreate",
      "jobObjectCreate",
      "createJobObject",
    ]);
    this.handleId = Number(createFn());
  }

  get isClosed(): boolean {
    return this.closed;
  }

  assignPid(pid: number): void {
    if (this.closed) {
      throw new Error("Cannot assign PID to a closed NativeJobObject.");
    }
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error(`Invalid PID for Job Object assignment: ${pid}`);
    }

    if (this.nativeInstance?.assignPid) {
      this.nativeInstance.assignPid(pid);
      return;
    }

    const fn = getAddonFn<(handle: number, pid: number) => void>(this.addon, [
      "jobAssignPid",
      "jobObjectAssignPid",
      "assignPidToJobObject",
    ]);
    fn(this.handleId!, pid);
  }

  terminate(exitCode = 1): void {
    if (this.closed) return;
    if (this.nativeInstance?.terminate) {
      this.nativeInstance.terminate(exitCode);
      return;
    }

    const fn = getAddonFn<(handle: number, exitCode?: number) => void>(
      this.addon,
      ["jobTerminate", "jobObjectTerminate", "terminateJobObject"],
    );
    fn(this.handleId!, exitCode);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;

    if (this.nativeInstance?.close) {
      this.nativeInstance.close();
      this.nativeInstance = null;
      return;
    }

    if (this.handleId !== null) {
      const fn = getAddonFn<(handle: number) => void>(this.addon, [
        "jobClose",
        "jobObjectClose",
        "closeJobObject",
      ]);
      fn(this.handleId);
      this.handleId = null;
    }
  }
}

// ============================================================================
// NativeSandbox (Restricted Token + Job Object Command Runner)
// ============================================================================

interface RawSandboxRunResult {
  exitCode?: number | null;
  exit_code?: number | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  timed_out?: boolean;
  restrictedTokenUsed?: boolean;
  restricted_token_used?: boolean;
  jobObjectUsed?: boolean;
  job_object_used?: boolean;
  durationMs?: number;
  duration_ms?: number;
  pid?: number;
  error?: string;
}

export class NativeSandbox {
  private readonly addonPath?: string;
  private readonly injectedAddon?: RawNativeAddon;

  constructor(options?: { addonPath?: string; addon?: RawNativeAddon }) {
    this.addonPath = options?.addonPath;
    this.injectedAddon = options?.addon;
  }

  private getAddon(): RawNativeAddon {
    return this.injectedAddon ?? loadNativeAddon(this.addonPath);
  }

  run(
    cmd: string,
    args: readonly string[] = [],
    opts: Partial<SandboxRunOptions> = {},
  ): SandboxRunResult {
    const cleanCmd = cmd.trim();
    if (!cleanCmd) {
      throw new Error("NativeSandbox.run requires a non-empty command.");
    }

    const parsedOpts = SandboxRunOptionsSchema.parse(opts);
    const addon = this.getAddon();
    const fn = getAddonFn<
      (
        cmd: string,
        args: string[],
        options?: Record<string, unknown>,
      ) => RawSandboxRunResult
    >(addon, ["runSandboxed", "sandboxRun", "run_sandboxed"]);

    const nativeOpts: Record<string, unknown> = {
      timeoutMs: parsedOpts.timeoutMs,
      inheritEnv: parsedOpts.inheritEnv,
    };
    if (parsedOpts.cwd !== undefined) nativeOpts["cwd"] = parsedOpts.cwd;
    if (parsedOpts.env !== undefined) nativeOpts["env"] = parsedOpts.env;
    if (parsedOpts.maxMemoryBytes !== undefined) {
      nativeOpts["maxMemoryBytes"] = parsedOpts.maxMemoryBytes;
    }
    if (parsedOpts.maxProcesses !== undefined) {
      nativeOpts["maxProcesses"] = parsedOpts.maxProcesses;
    }
    if (parsedOpts.maxOutputBytes !== undefined) {
      nativeOpts["maxOutputBytes"] = parsedOpts.maxOutputBytes;
    }

    const raw = fn(cleanCmd, [...args], nativeOpts);

    return SandboxRunResultSchema.parse({
      exitCode: raw.exitCode ?? raw.exit_code ?? null,
      stdout: raw.stdout ?? "",
      stderr: raw.stderr ?? "",
      timedOut: Boolean(raw.timedOut ?? raw.timed_out ?? false),
      restrictedTokenUsed: Boolean(
        raw.restrictedTokenUsed ?? raw.restricted_token_used ?? false,
      ),
      jobObjectUsed: Boolean(raw.jobObjectUsed ?? raw.job_object_used ?? false),
      durationMs: Number(raw.durationMs ?? raw.duration_ms ?? 0),
      pid: raw.pid ?? undefined,
      error: raw.error ?? undefined,
    });
  }

  static run(
    cmd: string,
    args: readonly string[] = [],
    opts: Partial<SandboxRunOptions> = {},
    addonPath?: string,
  ): SandboxRunResult {
    return new NativeSandbox({ addonPath }).run(cmd, args, opts);
  }
}

// ============================================================================
// Named Pipe Security Helpers (§1.2, §1.3)
// ============================================================================

interface RawPipeDaclResult {
  pipePath?: string;
  pipe_path?: string;
  currentUserSid?: string;
  current_user_sid?: string;
  allowedSids?: string[];
  allowed_sids?: string[];
  currentUserOnly?: boolean;
  current_user_only?: boolean;
  isCurrentUserOnly?: boolean;
  ok?: boolean;
  daclProtected?: boolean;
  dacl_protected?: boolean;
  sddl?: string;
  error?: string;
}

/**
 * Returns the current Windows user's SID string (e.g. `S-1-5-21-...`).
 */
export function getCurrentUserSid(
  addonPath?: string,
  addonOverride?: RawNativeAddon,
): string {
  const addon = addonOverride ?? loadNativeAddon(addonPath);
  const fn = getAddonFn<() => string>(addon, [
    "currentUserSid",
    "getCurrentUserSid",
    "current_user_sid",
  ]);
  const sid = fn();
  if (!sid || !sid.startsWith("S-1-")) {
    throw new Error(`Unexpected current user SID returned by native addon: "${sid}"`);
  }
  return sid;
}

/**
 * Queries the live Win32 kernel DACL on a named pipe and verifies that ONLY
 * the current user's SID has access (no Everyone, no Authenticated Users).
 */
export function verifyPipeDaclCurrentUserOnly(
  pipePath: string,
  addonPath?: string,
  addonOverride?: RawNativeAddon,
): PipeDaclVerificationResult {
  const cleanPipe = pipePath.trim();
  if (!cleanPipe) {
    throw new Error("verifyPipeDaclCurrentUserOnly requires a non-empty pipePath.");
  }

  const addon = addonOverride ?? loadNativeAddon(addonPath);
  const fn = getAddonFn<(pipePath: string) => boolean | RawPipeDaclResult>(
    addon,
    [
      "verifyPipeDacl",
      "verifyPipeDaclCurrentUserOnly",
      "verifyPipeDaclIsCurrentUserOnly",
      "verify_pipe_dacl",
    ],
  );

  const raw = fn(cleanPipe);
  if (typeof raw === "boolean") {
    const sid = getCurrentUserSid(addonPath, addon);
    return PipeDaclVerificationResultSchema.parse({
      pipePath: cleanPipe,
      currentUserSid: sid,
      allowedSids: raw ? [sid] : [],
      currentUserOnly: raw,
    });
  }

  return parsePipeDaclRaw(raw, cleanPipe, addonPath, addon);
}

function parsePipeDaclRaw(
  raw: RawPipeDaclResult,
  fallbackPath: string,
  addonPath?: string,
  addon?: RawNativeAddon,
): PipeDaclVerificationResult {
  const sid =
    raw.currentUserSid ??
    raw.current_user_sid ??
    getCurrentUserSid(addonPath, addon);
  const currentUserOnly = Boolean(
    raw.currentUserOnly ??
      raw.current_user_only ??
      raw.isCurrentUserOnly ??
      raw.ok ??
      false,
  );
  return PipeDaclVerificationResultSchema.parse({
    pipePath: raw.pipePath ?? raw.pipe_path ?? fallbackPath,
    currentUserSid: sid,
    allowedSids:
      raw.allowedSids ?? raw.allowed_sids ?? (currentUserOnly ? [sid] : []),
    currentUserOnly,
    daclProtected: raw.daclProtected ?? raw.dacl_protected ?? undefined,
    sddl: raw.sddl ?? undefined,
    error: raw.error ?? undefined,
  });
}

/**
 * Applies a protected current-user-only SID DACL (`D:P(A;;GA;;;<USER_SID>)`)
 * to an existing named pipe via `SetNamedSecurityInfoW` and verifies it live.
 */
export function setPipeDaclCurrentUserOnly(
  pipePath: string,
  addonPath?: string,
  addonOverride?: RawNativeAddon,
): PipeDaclVerificationResult {
  const cleanPipe = pipePath.trim();
  if (!cleanPipe) {
    throw new Error("setPipeDaclCurrentUserOnly requires a non-empty pipePath.");
  }
  const addon = addonOverride ?? loadNativeAddon(addonPath);
  const fn = getAddonFn<(pipePath: string) => RawPipeDaclResult>(addon, [
    "setPipeDaclCurrentUserOnly",
    "set_pipe_dacl_current_user_only",
  ]);
  const raw = fn(cleanPipe);
  return parsePipeDaclRaw(raw, cleanPipe, addonPath, addon);
}

// ============================================================================
// NativeSecurePipeServer (Current-User SID DACL + PIPE_REJECT_REMOTE_CLIENTS)
// ============================================================================

export interface PipeServerEvent {
  kind: "connect" | "message" | "oversized" | "disconnect";
  connId: number;
  payload?: string;
}

interface RawPipeServerEvent {
  kind?: string;
  connId?: number;
  conn_id?: number;
  payload?: string | null;
}

function normalizePipeServerEvent(raw: RawPipeServerEvent): PipeServerEvent {
  const kind =
    raw.kind === "connect" ||
    raw.kind === "message" ||
    raw.kind === "oversized" ||
    raw.kind === "disconnect"
      ? raw.kind
      : "disconnect";
  return {
    kind,
    connId: Number(raw.connId ?? raw.conn_id ?? 0),
    ...(typeof raw.payload === "string" ? { payload: raw.payload } : {}),
  };
}

/**
 * Wraps the Rust Win32 `SecureNamedPipeServer` (`CreateNamedPipeW` with
 * `D:P(A;;GA;;;<USER_SID>)`, `FILE_FLAG_FIRST_PIPE_INSTANCE`, `FILE_FLAG_OVERLAPPED`,
 * and `PIPE_REJECT_REMOTE_CLIENTS`).
 */
export class NativeSecurePipeServer {
  readonly pipePath: string;
  private readonly addon: RawNativeAddon;
  private readonly addonPath?: string;
  private serverId: number | null;
  private closed = false;

  constructor(
    pipePath: string,
    options?: { addonPath?: string; addon?: RawNativeAddon },
  ) {
    const cleanPipe = pipePath.trim();
    if (!cleanPipe) {
      throw new Error("NativeSecurePipeServer requires a non-empty pipePath.");
    }
    this.pipePath = cleanPipe;
    this.addonPath = options?.addonPath;
    this.addon = options?.addon ?? loadNativeAddon(options?.addonPath);

    const createFn = getAddonFn<(pipePath: string) => number>(this.addon, [
      "pipeServerCreate",
      "pipe_server_create",
    ]);
    this.serverId = Number(createFn(cleanPipe));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  pollEvents(): PipeServerEvent[] {
    if (this.closed || this.serverId === null) return [];
    const fn = getAddonFn<(id: number) => RawPipeServerEvent[]>(this.addon, [
      "pipeServerPoll",
      "pipe_server_poll",
    ]);
    return (fn(this.serverId) ?? []).map(normalizePipeServerEvent);
  }

  async waitEvents(timeoutMs = 150): Promise<PipeServerEvent[]> {
    if (this.closed || this.serverId === null) return [];
    const bounded = Math.max(0, Math.min(60_000, Math.trunc(timeoutMs)));
    if (hasAddonFn(this.addon, ["pipeServerWaitEvents", "pipe_server_wait_events"])) {
      const fn = getAddonFn<
        (id: number, timeoutMs: number) => Promise<RawPipeServerEvent[]>
      >(this.addon, ["pipeServerWaitEvents", "pipe_server_wait_events"]);
      const events = await fn(this.serverId, bounded);
      return (events ?? []).map(normalizePipeServerEvent);
    }
    return this.pollEvents();
  }

  sendLine(connId: number, line: string): boolean {
    if (this.closed || this.serverId === null) return false;
    const fn = getAddonFn<(id: number, connId: number, line: string) => boolean>(
      this.addon,
      ["pipeServerSend", "pipe_server_send"],
    );
    return Boolean(fn(this.serverId, connId, line));
  }

  broadcastLine(line: string): number {
    if (this.closed || this.serverId === null) return 0;
    const fn = getAddonFn<(id: number, line: string) => number>(this.addon, [
      "pipeServerBroadcast",
      "pipe_server_broadcast",
    ]);
    return Number(fn(this.serverId, line));
  }

  getClientCount(): number {
    if (this.closed || this.serverId === null) return 0;
    const fn = getAddonFn<(id: number) => number>(this.addon, [
      "pipeServerClientCount",
      "pipe_server_client_count",
    ]);
    return Number(fn(this.serverId));
  }

  verifyDacl(): PipeDaclVerificationResult {
    return verifyPipeDaclCurrentUserOnly(
      this.pipePath,
      this.addonPath,
      this.addon,
    );
  }

  close(): boolean {
    if (this.closed || this.serverId === null) return false;
    this.closed = true;
    const id = this.serverId;
    this.serverId = null;
    const fn = getAddonFn<(id: number) => boolean>(this.addon, [
      "pipeServerClose",
      "pipe_server_close",
    ]);
    return Boolean(fn(id));
  }
}

// ============================================================================
// Kill Switch: Named Stop Events & Process Lifecycle Helpers (§1.3, §5.5)
// ============================================================================

/**
 * Wraps a Win32 manual-reset named stop event (`Local\karta-stop-<id>`) created
 * with a current-user-SID-only protected DACL (`D:P(A;;GA;;;<USER_SID>)`).
 */
export class NativeStopEvent {
  readonly name: string;
  private readonly addon: RawNativeAddon;
  private readonly addonPath?: string;
  private handleId: number | null;
  private closed = false;

  constructor(
    name: string,
    options?: { addonPath?: string; addon?: RawNativeAddon },
  ) {
    const cleanName = name.trim();
    if (!cleanName) {
      throw new Error("NativeStopEvent requires a non-empty event name.");
    }
    this.name = cleanName;
    this.addonPath = options?.addonPath;
    this.addon = options?.addon ?? loadNativeAddon(options?.addonPath);

    const createFn = getAddonFn<(name: string) => number>(this.addon, [
      "createStopEvent",
      "create_stop_event",
    ]);
    this.handleId = Number(createFn(cleanName));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  wait(timeoutMs = 0): boolean {
    if (this.closed || this.handleId === null) {
      return false;
    }
    const fn = getAddonFn<(handleId: number, timeoutMs: number) => boolean>(
      this.addon,
      ["waitStopEvent", "wait_stop_event"],
    );
    return Boolean(fn(this.handleId, Math.max(0, Math.trunc(timeoutMs))));
  }

  reset(): void {
    if (this.closed || this.handleId === null) return;
    const fn = getAddonFn<(handleId: number) => void>(this.addon, [
      "resetStopEvent",
      "reset_stop_event",
    ]);
    fn(this.handleId);
  }

  verifyDacl(): PipeDaclVerificationResult {
    return verifyStopEventDacl(this.name, this.addonPath, this.addon);
  }

  close(): boolean {
    if (this.closed || this.handleId === null) return false;
    this.closed = true;
    const id = this.handleId;
    this.handleId = null;
    const fn = getAddonFn<(handleId: number) => boolean>(this.addon, [
      "closeStopEvent",
      "close_stop_event",
    ]);
    return Boolean(fn(id));
  }
}

export function createStopEvent(
  name: string,
  options?: { addonPath?: string; addon?: RawNativeAddon },
): NativeStopEvent {
  return new NativeStopEvent(name, options);
}

export function signalStopEvent(
  name: string,
  addonPath?: string,
  addonOverride?: RawNativeAddon,
): void {
  const cleanName = name.trim();
  if (!cleanName) {
    throw new Error("signalStopEvent requires a non-empty event name.");
  }
  const addon = addonOverride ?? loadNativeAddon(addonPath);
  const fn = getAddonFn<(name: string) => void>(addon, [
    "signalStopEvent",
    "signal_stop_event",
  ]);
  fn(cleanName);
}

export function verifyStopEventDacl(
  name: string,
  addonPath?: string,
  addonOverride?: RawNativeAddon,
): PipeDaclVerificationResult {
  const cleanName = name.trim();
  if (!cleanName) {
    throw new Error("verifyStopEventDacl requires a non-empty event name.");
  }
  const addon = addonOverride ?? loadNativeAddon(addonPath);
  const fn = getAddonFn<(name: string) => RawPipeDaclResult>(addon, [
    "verifyStopEventDacl",
    "verify_stop_event_dacl",
  ]);
  const raw = fn(cleanName);
  return parsePipeDaclRaw(raw, cleanName, addonPath, addon);
}

export function terminateProcessByPid(
  pid: number,
  exitCode = 1,
  addonPath?: string,
  addonOverride?: RawNativeAddon,
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid PID for terminateProcessByPid: ${pid}`);
  }
  const addon = addonOverride ?? loadNativeAddon(addonPath);
  const fn = getAddonFn<(pid: number, exitCode?: number) => boolean>(addon, [
    "terminateProcessByPid",
    "terminate_process_by_pid",
  ]);
  return Boolean(fn(pid, exitCode));
}

export function isProcessAlive(
  pid: number,
  addonPath?: string,
  addonOverride?: RawNativeAddon,
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const addon = addonOverride ?? loadNativeAddon(addonPath);
  const fn = getAddonFn<(pid: number) => boolean>(addon, [
    "isProcessAlive",
    "is_process_alive",
  ]);
  return Boolean(fn(pid));
}

export function waitForProcessExit(
  pid: number,
  timeoutMs = 2_000,
  addonPath?: string,
  addonOverride?: RawNativeAddon,
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return true;
  }
  const addon = addonOverride ?? loadNativeAddon(addonPath);
  const fn = getAddonFn<(pid: number, timeoutMs: number) => boolean>(addon, [
    "waitForProcessExit",
    "wait_for_process_exit",
  ]);
  return Boolean(fn(pid, Math.max(0, Math.trunc(timeoutMs))));
}
