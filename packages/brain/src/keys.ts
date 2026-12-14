import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_VAULT_NAMESPACE,
  findBuiltInProvider,
  ProviderIdSchema,
  type CustomProviderConfig,
  type VaultEntryMeta,
} from "@anvikta-labs/karta-shared";

export function resolveWindowsPowerShellPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const rawRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR;
  const trimmed = rawRoot?.trim();
  const systemRoot = trimmed && /^[a-zA-Z]:[\\/]/.test(trimmed) ? trimmed : "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export interface KeyStore {
  get(providerId: string): string | undefined;
  set(providerId: string, apiKey: string): void;
  delete(providerId: string): boolean;
  listProviders(): string[];
}

export class MemoryKeyStore implements KeyStore {
  private readonly keys = new Map<string, string>();

  constructor(initial?: Record<string, string>) {
    for (const [k, v] of Object.entries(initial ?? {})) {
      const trimmed = v.trim();
      if (trimmed) {
        this.keys.set(k.toLowerCase(), trimmed);
      }
    }
  }

  get(providerId: string): string | undefined {
    return this.keys.get(providerId.toLowerCase());
  }

  set(providerId: string, apiKey: string): void {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new Error("API key cannot be empty.");
    }
    this.keys.set(providerId.toLowerCase(), trimmed);
  }

  delete(providerId: string): boolean {
    return this.keys.delete(providerId.toLowerCase());
  }

  listProviders(): string[] {
    return [...this.keys.keys()].sort();
  }
}

const CRED_TARGET_PREFIX = "karta/api-key/";

function credentialTargetFor(providerId: string): string {
  const safe = ProviderIdSchema.parse(providerId.trim()).toLowerCase();
  return `${CRED_TARGET_PREFIX}${safe}`;
}

/**
 * Windows Credential Manager fallback adapter using Advapi32 P/Invoke via PowerShell.
 */
export class WindowsCredentialStore implements KeyStore {
  private readonly enabled: boolean;
  private cachedTargets: Set<string> | null = null;

  constructor(platform: NodeJS.Platform = process.platform) {
    this.enabled = platform === "win32";
  }

  private ensureTargetIndex(): Set<string> {
    if (this.cachedTargets !== null) {
      return this.cachedTargets;
    }
    this.cachedTargets = new Set(this.listProviders());
    return this.cachedTargets;
  }

  private runPs(script: string, extraEnv: Record<string, string> = {}): string {
    if (!this.enabled) {
      return "";
    }
    const output = execFileSync(
      resolveWindowsPowerShellPath(process.env),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...extraEnv },
        windowsHide: true,
      },
    );
    return output.trim();
  }

  private static readonly P_INVOKE = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class KartaWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWrite([In] ref CREDENTIAL userCredential, [In] uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDelete(string target, uint type, uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredEnumerate(string filter, uint flags, out int count, out IntPtr pCredentials);

  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr buffer);

  public static string ReadSecret(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) return "";
    try {
      var cred = Marshal.PtrToStructure<CREDENTIAL>(ptr);
      if (cred.CredentialBlobSize == 0 || cred.CredentialBlob == IntPtr.Zero) return "";
      var bytes = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
      return Encoding.Unicode.GetString(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static bool WriteSecret(string target, string secret) {
    var bytes = Encoding.Unicode.GetBytes(secret);
    var blob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      var cred = new CREDENTIAL {
        Type = 1,
        TargetName = target,
        UserName = "karta",
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = blob,
        Persist = 2
      };
      return CredWrite(ref cred, 0);
    } finally {
      Marshal.FreeHGlobal(blob);
    }
  }

  public static bool DeleteSecret(string target) {
    return CredDelete(target, 1, 0);
  }

  public static string[] ListTargets(string filter) {
    int count;
    IntPtr ptr;
    if (!CredEnumerate(filter, 0, out count, out ptr)) return new string[0];
    try {
      var results = new string[count];
      for (int i = 0; i < count; i++) {
        IntPtr credPtr = Marshal.ReadIntPtr(ptr, i * IntPtr.Size);
        var cred = Marshal.PtrToStructure<CREDENTIAL>(credPtr);
        results[i] = cred.TargetName;
      }
      return results;
    } finally {
      CredFree(ptr);
    }
  }
}
"@
`;

  get(providerId: string): string | undefined {
    if (!this.enabled) return undefined;
    const normalized = providerId.toLowerCase();
    // Single CredEnumerate avoids spawning PowerShell for every unset provider.
    if (!this.ensureTargetIndex().has(normalized)) {
      return undefined;
    }
    try {
      const target = credentialTargetFor(normalized);
      const val = this.runPs(
        `${WindowsCredentialStore.P_INVOKE}; [KartaWinCred]::ReadSecret($env:KARTA_CRED_TARGET)`,
        { KARTA_CRED_TARGET: target },
      );
      return val.length > 0 ? val : undefined;
    } catch {
      return undefined;
    }
  }

  set(providerId: string, apiKey: string): void {
    if (!this.enabled) {
      throw new Error("Windows Credential Manager is only available on Windows.");
    }
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new Error("API key cannot be empty.");
    }
    const target = credentialTargetFor(providerId);
    const ok = this.runPs(
      `${WindowsCredentialStore.P_INVOKE}; if ([KartaWinCred]::WriteSecret($env:KARTA_CRED_TARGET, $env:KARTA_CRED_SECRET)) { 'OK' } else { exit 1 }`,
      { KARTA_CRED_TARGET: target, KARTA_CRED_SECRET: trimmed },
    );
    if (ok !== "OK") {
      throw new Error(`Failed to store credential for provider "${providerId}".`);
    }
    this.cachedTargets = null;
  }

  delete(providerId: string): boolean {
    if (!this.enabled) return false;
    try {
      const target = credentialTargetFor(providerId);
      const res = this.runPs(
        `${WindowsCredentialStore.P_INVOKE}; if ([KartaWinCred]::DeleteSecret($env:KARTA_CRED_TARGET)) { 'DELETED' } else { 'MISSING' }`,
        { KARTA_CRED_TARGET: target },
      );
      this.cachedTargets = null;
      return res === "DELETED";
    } catch {
      return false;
    }
  }

  listProviders(): string[] {
    if (!this.enabled) return [];
    try {
      const res = this.runPs(
        `${WindowsCredentialStore.P_INVOKE}; [KartaWinCred]::ListTargets('${CRED_TARGET_PREFIX}*') -join "\`n"`,
      );
      if (!res) return [];
      return res
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith(CRED_TARGET_PREFIX))
        .map((line) => line.slice(CRED_TARGET_PREFIX.length))
        .sort();
    } catch {
      return [];
    }
  }
}

// ============================================================================
// Optional Rust Native Vault Adapter (karta-native.node DPAPI + CredManager)
// ============================================================================

export interface NativeVaultKeyAdapter {
  readonly namespace?: string;
  getApiKey(provider: string): string | null;
  setApiKey(provider: string, apiKey: string): void;
  deleteApiKey(provider: string): boolean;
  listEntries?(): VaultEntryMeta[];
  listApiKeyProviders?(): string[];
}

interface RawBrainNativeAddon {
  [key: string]: unknown;
}

const brainModuleRequire = createRequire(import.meta.url);
const brainAddonCache = new Map<string, RawBrainNativeAddon>();

function normalizeVaultNamespace(namespace?: string): string {
  const raw = (namespace ?? DEFAULT_VAULT_NAMESPACE).trim();
  if (!raw) return DEFAULT_VAULT_NAMESPACE;
  return raw.endsWith("/") ? raw : `${raw}/`;
}

function findWorkspaceRootForAddon(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      fs.existsSync(path.join(current, "Cargo.toml")) &&
      fs.existsSync(path.join(current, "native", "addon"))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function collectOptionalBrainAddonPaths(explicitPath?: string): string[] {
  const candidates: string[] = [];
  const pushUnique = (candidate?: string | null) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  pushUnique(explicitPath);
  pushUnique(process.env["KARTA_NATIVE_ADDON_PATH"]);

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const roots = [
    findWorkspaceRootForAddon(moduleDir),
    findWorkspaceRootForAddon(process.cwd()),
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
    pushUnique(path.join(norm, "karta", "target", "release", "karta_native_addon.dll"));
    pushUnique(path.join(norm, "karta", "target", "debug", "karta_native_addon.dll"));
  }

  // Always preserve priority order (explicit -> env -> native/addon/karta-native.node -> DLLs)
  // because `cargo build -p karta-native-host` overwrites target/debug/karta_native_addon.dll
  // with a `--no-default-features` build lacking napi exports.
  const existing: string[] = [];
  for (const filePath of candidates) {
    try {
      if (fs.statSync(filePath).isFile()) {
        existing.push(filePath);
      }
    } catch {
      // Ignore missing or unreadable candidates.
    }
  }
  return existing;
}

function tryUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup; ignore missing or locked temp files.
  }
}

function materializeLoadableAddonPath(sourcePath: string): string {
  if (sourcePath.toLowerCase().endsWith(".node")) {
    return sourcePath;
  }
  const bytes = fs.readFileSync(sourcePath);
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const cacheDir = path.join(os.tmpdir(), "karta-native-addon-cache");
  fs.mkdirSync(cacheDir, { recursive: true });

  const targetPath = path.join(cacheDir, `karta-native-${hash}.node`);
  try {
    if (fs.statSync(targetPath).size === bytes.length) return targetPath;
  } catch {
    // Cache miss; write below.
  }

  const tmpPath = path.join(cacheDir, `karta-native-${hash}-${process.pid}-${Date.now()}.tmp.node`);
  try {
    fs.writeFileSync(tmpPath, bytes);
  } catch (err) {
    tryUnlink(tmpPath);
    throw err;
  }

  try {
    fs.renameSync(tmpPath, targetPath);
    return targetPath;
  } catch {
    if (fs.existsSync(targetPath)) {
      tryUnlink(tmpPath);
      return targetPath;
    }
    return tmpPath;
  }
}

function getOptionalAddonFn<T extends (...args: never[]) => unknown>(
  addon: RawBrainNativeAddon,
  names: readonly string[],
): T | undefined {
  for (const name of names) {
    const fn = addon[name];
    if (typeof fn === "function") {
      return fn as T;
    }
  }
  return undefined;
}

function loadBrainAddon(resolved: string): RawBrainNativeAddon | undefined {
  try {
    const stat = fs.statSync(resolved);
    const cacheKey = `${resolved}:${stat.mtimeMs}:${stat.size}`;
    const cached = brainAddonCache.get(cacheKey);
    if (cached) return cached;

    const loadable = materializeLoadableAddonPath(resolved);
    const loaded = brainModuleRequire(loadable) as RawBrainNativeAddon;
    if (!loaded || typeof loaded !== "object") return undefined;
    brainAddonCache.set(cacheKey, loaded);
    return loaded;
  } catch {
    // Try next candidate (e.g., skip non-napi target/debug DLL built by karta-native-host).
    return undefined;
  }
}

/**
 * Attempts to load the Rust napi-rs DPAPI/Credential Manager vault from `karta-native.node`.
 * Returns `undefined` cleanly when the native addon is not built or not available.
 */
export function loadOptionalNativeVaultAdapter(options?: {
  namespace?: string;
  addonPath?: string;
  platform?: NodeJS.Platform;
}): NativeVaultKeyAdapter | undefined {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") return undefined;

  const candidates = collectOptionalBrainAddonPaths(options?.addonPath);
  if (candidates.length === 0) return undefined;

  const namespace = normalizeVaultNamespace(options?.namespace);

  for (const resolved of candidates) {
    const addon = loadBrainAddon(resolved);
    if (!addon) continue;

    const getApiKeyFn = getOptionalAddonFn<
      (namespace: string, provider: string) => string | null | undefined
    >(addon, ["vaultGetApiKey", "getApiKey"]);
    const setApiKeyFn = getOptionalAddonFn<
      (namespace: string, provider: string, apiKey: string) => void
    >(addon, ["vaultSetApiKey", "setApiKey"]);
    const deleteApiKeyFn = getOptionalAddonFn<(namespace: string, provider: string) => boolean>(
      addon,
      ["vaultDeleteApiKey", "deleteApiKey"],
    );
    const listEntriesFn = getOptionalAddonFn<
      (namespace: string) => Array<{
        key: string;
        kind?: string;
        allowedTargets?: string[];
        allowed_targets?: string[];
        createdAt?: string;
        created_at?: string;
      }>
    >(addon, ["vaultListEntries", "listEntries"]);

    if (!getApiKeyFn || !setApiKeyFn || !deleteApiKeyFn) {
      continue;
    }

    return {
      namespace,
      getApiKey(provider: string): string | null {
        const val = getApiKeyFn(namespace, provider);
        return typeof val === "string" && val.length > 0 ? val : null;
      },
      setApiKey(provider: string, apiKey: string): void {
        setApiKeyFn(namespace, provider, apiKey);
      },
      deleteApiKey(provider: string): boolean {
        return Boolean(deleteApiKeyFn(namespace, provider));
      },
      listEntries(): VaultEntryMeta[] {
        if (!listEntriesFn) return [];
        const rows = listEntriesFn(namespace) ?? [];
        return rows.map((row) => ({
          key: row.key,
          kind: row.kind === "api_key" ? "api_key" : "secret",
          allowedTargets: row.allowedTargets ?? row.allowed_targets ?? [],
          createdAt: row.createdAt ?? row.created_at,
          namespace,
        }));
      },
      listApiKeyProviders(): string[] {
        if (!listEntriesFn) return [];
        const rows = listEntriesFn(namespace) ?? [];
        return rows
          .filter((row) => row.kind === "api_key")
          .map((row) => row.key.toLowerCase())
          .sort();
      },
    };
  }
  return undefined;
}

export function isNativeVaultAddonAvailable(addonPath?: string): boolean {
  return Boolean(loadOptionalNativeVaultAdapter({ addonPath }));
}

export interface NativeVaultKeyStoreOptions {
  /** Explicit native vault adapter (e.g. `NativeVault` from `@anvikta-labs/karta-drivers`). */
  vault?: NativeVaultKeyAdapter;
  /** Vault namespace prefix (default `"karta/vault/"`). */
  namespace?: string;
  /** Explicit path to `karta-native.node`. */
  addonPath?: string;
  /** Fallback KeyStore when native addon is unavailable or reading legacy keys (pass `null` to disable fallback). */
  fallback?: KeyStore | null;
  /** Target platform override (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

/**
 * KeyStore backed by the Rust DPAPI + Windows Credential Manager vault (`karta-native.node`)
 * when available, with transparent fallback to `WindowsCredentialStore` (PowerShell Advapi32).
 */
export class NativeVaultKeyStore implements KeyStore {
  private readonly vault?: NativeVaultKeyAdapter;
  private readonly fallback?: KeyStore;
  readonly usingNativeVault: boolean;

  constructor(options: NativeVaultKeyStoreOptions = {}) {
    const platform = options.platform ?? process.platform;
    this.vault =
      options.vault ??
      loadOptionalNativeVaultAdapter({
        namespace: options.namespace,
        addonPath: options.addonPath,
        platform,
      });
    this.usingNativeVault = this.vault !== undefined;
    this.fallback =
      options.fallback === null
        ? undefined
        : options.fallback ?? new WindowsCredentialStore(platform);
  }

  get(providerId: string): string | undefined {
    const safeId = ProviderIdSchema.parse(providerId.trim()).toLowerCase();
    if (this.vault) {
      try {
        const val = this.vault.getApiKey(safeId)?.trim();
        if (val) return val;
      } catch {
        // Fall through to legacy fallback if native lookup fails.
      }
    }
    return this.fallback?.get(safeId);
  }

  set(providerId: string, apiKey: string): void {
    const safeId = ProviderIdSchema.parse(providerId.trim()).toLowerCase();
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new Error("API key cannot be empty.");
    }
    if (this.vault) {
      this.vault.setApiKey(safeId, trimmed);
      return;
    }
    if (this.fallback) {
      this.fallback.set(safeId, trimmed);
      return;
    }
    throw new Error("No credential store is available on this platform.");
  }

  delete(providerId: string): boolean {
    const safeId = ProviderIdSchema.parse(providerId.trim()).toLowerCase();
    let deleted = false;
    if (this.vault) {
      try {
        deleted = this.vault.deleteApiKey(safeId) || deleted;
      } catch {
        // Best-effort native delete; also check fallback below.
      }
    }
    if (this.fallback) {
      deleted = this.fallback.delete(safeId) || deleted;
    }
    return deleted;
  }

  listProviders(): string[] {
    const providers = new Set<string>();
    if (this.vault) {
      try {
        const fromVault = this.vault.listApiKeyProviders
          ? this.vault.listApiKeyProviders()
          : (this.vault.listEntries?.() ?? [])
              .filter((entry) => entry.kind === "api_key")
              .map((entry) => entry.key);
        for (const p of fromVault) {
          if (p) providers.add(p.toLowerCase());
        }
      } catch {
        // Fall through to fallback provider listing.
      }
    }
    if (this.fallback) {
      for (const p of this.fallback.listProviders()) {
        if (p) providers.add(p.toLowerCase());
      }
    }
    return [...providers].sort();
  }
}

/**
 * Creates Karta's default KeyStore: prefers the Rust DPAPI/Credential Manager vault when
 * `karta-native.node` is available and falls back cleanly to `WindowsCredentialStore`.
 */
export function createDefaultKeyStore(options?: NativeVaultKeyStoreOptions): KeyStore {
  return new NativeVaultKeyStore(options);
}

export interface DetectedKey {
  providerId: string;
  key: string;
  source: "env" | "credential_manager";
  sourceDetail: string;
}

export function detectProviderKey(
  providerId: string,
  options: {
    env?: Record<string, string | undefined>;
    keyStore?: KeyStore;
    customProvider?: CustomProviderConfig;
  } = {},
): DetectedKey | undefined {
  const env = options.env ?? process.env;
  const id = providerId.toLowerCase();

  if (options.customProvider?.keyName) {
    const val = env[options.customProvider.keyName]?.trim();
    if (val) {
      return {
        providerId: id,
        key: val,
        source: "env",
        sourceDetail: options.customProvider.keyName,
      };
    }
  }

  const builtIn = findBuiltInProvider(id);
  if (builtIn) {
    for (const envVar of builtIn.envVars) {
      const val = env[envVar]?.trim();
      if (val) {
        return {
          providerId: id,
          key: val,
          source: "env",
          sourceDetail: envVar,
        };
      }
    }
  }

  if (options.keyStore) {
    const stored = options.keyStore.get(id)?.trim();
    if (stored) {
      return {
        providerId: id,
        key: stored,
        source: "credential_manager",
        sourceDetail: credentialTargetFor(id),
      };
    }
  }

  return undefined;
}

export function maskSecret(secret: string): string {
  if (secret.length <= 6) {
    return "****";
  }
  return `${secret.slice(0, 2)}****${secret.slice(-4)}`;
}
