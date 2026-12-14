import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  getDefaultBinDir,
  isSafeRelativeModelFilename,
  isStrictLoopbackHostname,
} from "@anvikta-labs/karta-shared";
import { findInstalledLlamaServer } from "@anvikta-labs/karta-brain";

export interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
}

export interface DownloadOptions {
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Optional Authorization header sent ONLY to the initial origin (stripped on cross-origin redirects). */
  initialOriginAuth?: string;
}

export interface LlamaReleaseAsset {
  tag: string;
  name: string;
  size: number;
  downloadUrl: string;
}

const MAX_REDIRECTS = 6;
const DEFAULT_MAX_ZIP_ENTRIES = 1024;
const DEFAULT_MAX_ZIP_BYTES = 1024 * 1024 * 1024;

function createAbortError(message = "Operation aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function getWindowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const rawRoot = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim();
  const systemRoot = rawRoot && path.isAbsolute(rawRoot) ? rawRoot : "C:\\Windows";
  return path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function isBlockedIpv4Octets(a: number, b: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved)
  return false;
}

function parseIpv6ToHextets(rawIp: string): number[] | null {
  let ip = rawIp.toLowerCase();
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = ip.slice(lastColon + 1);
    if (net.isIP(v4) !== 4) return null;
    const octets = v4.split(".").map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const nums: number[] = [];
    for (const part of side.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      nums.push(Number.parseInt(part, 16));
    }
    return nums;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(halves[0]!);
  const right = parseSide(halves[1]!);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedPrivateOrLoopbackHost(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (
    !normalized ||
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    isStrictLoopbackHostname(normalized)
  ) {
    return true;
  }

  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) {
    const parts = normalized.split(".").map(Number);
    return isBlockedIpv4Octets(parts[0]!, parts[1]!);
  }

  if (ipVersion === 6) {
    const g = parseIpv6ToHextets(normalized);
    if (!g) return true;

    const first4Zero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
    // :: (unspecified), ::1 (loopback), and IPv4-compatible ::/96
    if (first4Zero && g[4] === 0 && g[5] === 0) {
      if (g[6] === 0 && g[7]! <= 1) return true;
      return isBlockedIpv4Octets((g[6]! >> 8) & 0xff, g[6]! & 0xff);
    }
    // IPv4-mapped IPv6 ::ffff:0:0/96 (handles both WHATWG hex ::ffff:XXXX:YYYY and dotted form)
    if (first4Zero && g[4] === 0 && g[5] === 0xffff) {
      return isBlockedIpv4Octets((g[6]! >> 8) & 0xff, g[6]! & 0xff);
    }
    // IPv4-translated ::ffff:0:0:0/96
    if (first4Zero && g[4] === 0xffff && g[5] === 0) {
      return isBlockedIpv4Octets((g[6]! >> 8) & 0xff, g[6]! & 0xff);
    }
    // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
    if (
      g[0] === 0x0064 &&
      g[1] === 0xff9b &&
      ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)
    ) {
      return true;
    }
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) {
      return true;
    }
    // Unique local addresses fc00::/7
    if ((g[0]! & 0xfe00) === 0xfc00) {
      return true;
    }
    // Multicast ff00::/8
    if ((g[0]! & 0xff00) === 0xff00) {
      return true;
    }
  }

  return false;
}

export function assertSafeHttpsDownloadUrl(rawUrl: string): URL {
  if (!URL.canParse(rawUrl)) {
    throw new Error(`Invalid download URL: "${rawUrl}"`);
  }
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS download URL: "${rawUrl}"`);
  }
  if (isBlockedPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(`Refusing download from private/loopback host: "${parsed.hostname}"`);
  }
  return parsed;
}

async function fetchWithSafeRedirects(
  initialUrl: string,
  options: {
    headers?: Record<string, string>;
    initialOriginAuth?: string;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<Response> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  let currentUrl = assertSafeHttpsDownloadUrl(initialUrl);
  const initialOrigin = currentUrl.origin;
  let activeAuth = options.initialOriginAuth;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    const headers: Record<string, string> = {
      "User-Agent": "karta-setup/0.0.1",
      ...options.headers,
    };
    if (activeAuth && currentUrl.origin === initialOrigin) {
      headers.Authorization = activeAuth;
    }

    const res = await fetchFn(currentUrl.toString(), {
      headers,
      redirect: "manual",
      signal: options.signal,
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) {
        throw new Error(`HTTP ${res.status} redirect missing Location header from ${currentUrl.hostname}`);
      }
      await res.body?.cancel().catch(() => {});
      const resolved = new URL(loc, currentUrl).toString();
      const nextUrl = assertSafeHttpsDownloadUrl(resolved);
      if (nextUrl.origin !== initialOrigin) {
        activeAuth = undefined;
      }
      currentUrl = nextUrl;
      continue;
    }

    return res;
  }

  throw new Error(`Too many redirects (>${MAX_REDIRECTS}) while downloading ${initialUrl}`);
}

export async function downloadFileWithProgress(
  url: string,
  destPath: string,
  options: DownloadOptions = {},
): Promise<{ destPath: string; bytesWritten: number }> {
  const res = await fetchWithSafeRedirects(url, {
    initialOriginAuth: options.initialOriginAuth,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
  });

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Download failed (HTTP ${res.status} ${res.statusText}) for ${url}`);
  }
  if (!res.body) {
    throw new Error(`Download returned empty body for ${url}`);
  }

  const contentLengthHeader = res.headers.get("content-length");
  const parsedLen = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  const totalBytes = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : null;

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  const writer = fs.createWriteStream(partPath);
  let writerClosed = false;
  let writerError: Error | null = null;
  writer.once("close", () => {
    writerClosed = true;
  });
  writer.on("error", (err) => {
    writerError = err;
  });

  const reader = res.body.getReader();
  const onAbort = () => {
    void reader.cancel(options.signal?.reason).catch(() => {});
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  let downloadedBytes = 0;
  let lastReportAt = 0;

  try {
    if (options.signal?.aborted) {
      throw createAbortError();
    }

    while (true) {
      const { done, value } = await reader.read();
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      if (writerError) {
        throw writerError;
      }
      if (done) break;
      if (!value) continue;

      if (!writer.write(value)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            writer.off("error", onErr);
            resolve();
          };
          const onErr = (err: Error) => {
            writer.off("drain", onDrain);
            reject(err);
          };
          writer.once("drain", onDrain);
          writer.once("error", onErr);
        });
      }

      downloadedBytes += value.byteLength;
      const now = Date.now();
      if (options.onProgress && now - lastReportAt >= 150) {
        lastReportAt = now;
        options.onProgress({ downloadedBytes, totalBytes });
      }
    }

    await new Promise<void>((resolve, reject) => {
      if (writerError) {
        reject(writerError);
        return;
      }
      if (writerClosed) {
        resolve();
        return;
      }
      const onClose = () => {
        writer.off("error", onErr);
        resolve();
      };
      const onErr = (err: Error) => {
        writer.off("close", onClose);
        reject(err);
      };
      writer.once("close", onClose);
      writer.once("error", onErr);
      writer.end();
    });

    if (downloadedBytes <= 0) {
      throw new Error(`Download returned 0 bytes for ${url}`);
    }
    if (totalBytes !== null && downloadedBytes !== totalBytes) {
      throw new Error(
        `Incomplete download for ${url}: received ${downloadedBytes} of ${totalBytes} bytes`,
      );
    }

    options.onProgress?.({ downloadedBytes, totalBytes: totalBytes ?? downloadedBytes });

    if (fs.existsSync(destPath)) {
      fs.rmSync(destPath, { force: true });
    }
    fs.renameSync(partPath, destPath);
    return { destPath, bytesWritten: downloadedBytes };
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (!writerClosed && !writer.closed) {
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        writer.once("close", done);
        writer.once("error", done);
        writer.destroy();
      });
    }
    try {
      if (fs.existsSync(partPath)) {
        fs.rmSync(partPath, { force: true });
      }
    } catch {
      // Best-effort cleanup; never mask the original error on Windows.
    }
    throw err;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
}

const HF_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function buildHuggingFaceResolveUrl(repo: string, filename: string): string {
  const [owner, name] = repo.split("/");
  if (
    !HF_REPO_RE.test(repo) ||
    !owner ||
    !name ||
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".."
  ) {
    throw new Error(`Invalid Hugging Face repo id: "${repo}"`);
  }
  const trimmedFilename = filename.trim();
  if (
    !isSafeRelativeModelFilename(trimmedFilename) ||
    trimmedFilename === "." ||
    /[:\x00-\x1f]/.test(trimmedFilename)
  ) {
    throw new Error(`Refusing unsafe model filename: "${filename}"`);
  }
  return `https://huggingface.co/${repo}/resolve/main/${encodeURIComponent(trimmedFilename)}`;
}

export async function downloadHuggingFaceFile(
  repo: string,
  filename: string,
  modelsDir: string,
  options: Omit<DownloadOptions, "initialOriginAuth"> = {},
): Promise<{ destPath: string; skipped: boolean; bytesWritten: number }> {
  const url = buildHuggingFaceResolveUrl(repo, filename);
  const destPath = path.join(modelsDir, filename.trim());

  if (fs.existsSync(destPath)) {
    const stat = fs.statSync(destPath);
    if (stat.isFile() && stat.size > 0) {
      return { destPath, skipped: true, bytesWritten: stat.size };
    }
  }

  const hfToken = (process.env.HF_TOKEN ?? process.env.HUGGING_FACE_HUB_TOKEN)?.trim();
  const result = await downloadFileWithProgress(url, destPath, {
    ...options,
    initialOriginAuth: hfToken ? `Bearer ${hfToken}` : undefined,
  });
  return { ...result, skipped: false };
}

export function findWingetBinary(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (platform !== "win32") return undefined;
  if (env.LOCALAPPDATA) {
    const defaultWinget = path.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "winget.exe");
    if (isRegularFile(defaultWinget)) return defaultWinget;
  }
  const pathVar = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathVar.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1").trim();
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "winget.exe");
    if (isRegularFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function isWingetAvailable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(findWingetBinary(platform, env));
}

export function installLlamaViaWinget(
  options: { signal?: AbortSignal } = {},
): Promise<string | undefined> {
  const wingetBin = findWingetBinary();
  if (!wingetBin) {
    return Promise.reject(new Error("winget.exe was not found on this machine."));
  }
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError("WinGet installation cancelled"));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let cancelled = false;
    const child = spawn(
      wingetBin,
      [
        "install",
        "-e",
        "--id",
        "ggml.llamacpp",
        "--accept-source-agreements",
        "--accept-package-agreements",
      ],
      { stdio: "inherit" },
    );

    const cleanup = () => {
      options.signal?.removeEventListener("abort", onAbort);
      process.off("SIGINT", onSigint);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      cancelled = true;
      if (child.exitCode === null) {
        child.kill();
      }
      fail(createAbortError("WinGet installation cancelled"));
    };

    const onSigint = () => {
      cancelled = true;
      if (child.exitCode === null) {
        child.kill();
      }
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    process.on("SIGINT", onSigint);

    child.on("error", (err) => fail(err));
    child.on("close", (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (
        cancelled ||
        sig === "SIGINT" ||
        code === 3221225722 || // Windows STATUS_CONTROL_C_EXIT (0xC000013A)
        code === -1073741510
      ) {
        reject(createAbortError("WinGet installation cancelled"));
        return;
      }
      if (code === 0) {
        resolve(findInstalledLlamaServer());
      } else {
        reject(new Error(`winget exited with code ${code ?? "unknown"}`));
      }
    });
  });
}

interface GitHubReleaseApiItem {
  tag_name?: string;
  draft?: boolean;
  assets?: Array<{
    name?: string;
    size?: number;
    browser_download_url?: string;
  }>;
}

export async function findLatestLlamaWindowsAsset(
  variant: "cpu" | "vulkan",
  options: {
    arch?: NodeJS.Architecture;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<LlamaReleaseAsset> {
  const arch = (options.arch ?? process.arch) === "arm64" ? "arm64" : "x64";
  const assetRe = new RegExp(`^llama-[^/\\\\]+-bin-win-${variant}-${arch}\\.zip$`, "i");

  const res = await fetchWithSafeRedirects(
    "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10",
    {
      headers: { Accept: "application/vnd.github+json" },
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    },
  );
  if (!res.ok) {
    throw new Error(`Failed to query llama.cpp releases (HTTP ${res.status} ${res.statusText})`);
  }

  const releases = (await res.json()) as GitHubReleaseApiItem[];
  for (const rel of releases) {
    if (rel.draft || !Array.isArray(rel.assets)) continue;
    const match = rel.assets.find(
      (a) => a.name && a.browser_download_url && assetRe.test(a.name),
    );
    if (match?.name && match.browser_download_url) {
      assertSafeHttpsDownloadUrl(match.browser_download_url);
      return {
        tag: rel.tag_name ?? "latest",
        name: match.name,
        size: match.size ?? 0,
        downloadUrl: match.browser_download_url,
      };
    }
  }

  throw new Error(
    `No Windows ${variant}-${arch} archive found in recent ggml-org/llama.cpp releases.`,
  );
}

/**
 * Extracts a Windows zip archive safely into `destDir` with 2-pass Zip-Slip validation
 * and entry/size caps, flattening any single top-level folder so `llama-server.exe`
 * and its DLLs land directly in `destDir`.
 */
export function extractZipSafeWindows(
  zipPath: string,
  destDir: string,
  options: { maxEntries?: number; maxTotalBytes?: number } = {},
): void {
  fs.mkdirSync(destDir, { recursive: true });
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_ZIP_BYTES;
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipPath = $env:KARTA_ZIP_PATH
$destRoot = [System.IO.Path]::GetFullPath($env:KARTA_ZIP_DEST)
if (-not $destRoot.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {
  $destRoot = $destRoot + [System.IO.Path]::DirectorySeparatorChar
}
$maxEntries = [int]$env:KARTA_ZIP_MAX_ENTRIES
$maxTotalBytes = [int64]$env:KARTA_ZIP_MAX_BYTES

$archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
  if ($archive.Entries.Count -gt $maxEntries) {
    throw "Archive exceeds maximum entry limit ($maxEntries)."
  }
  $fileEntries = @($archive.Entries | Where-Object { -not $_.FullName.EndsWith('/') -and -not $_.FullName.EndsWith('\\') })

  $declaredBytes = [int64]0
  foreach ($entry in $fileEntries) {
    $rawName = $entry.FullName
    if ([string]::IsNullOrWhiteSpace($rawName)) {
      throw "Archive contains an empty entry name."
    }
    if ($rawName.StartsWith('/') -or $rawName.StartsWith('\\')) {
      throw "Refusing archive entry with leading slash: $rawName"
    }
    $norm = $rawName -replace '\\\\','/'
    if ($norm.Contains(':') -or $norm -match '[\\x00-\\x1f]') {
      throw "Refusing unsafe archive entry name: $rawName"
    }
    foreach ($seg in $norm.Split('/')) {
      if ([string]::IsNullOrEmpty($seg) -or $seg -eq '.' -or $seg -eq '..') {
        throw "Refusing archive entry with unsafe path segment: $rawName"
      }
    }
    $declaredBytes += [int64]$entry.Length
    if ($declaredBytes -gt $maxTotalBytes) {
      throw "Archive exceeds maximum uncompressed size limit."
    }
  }

  $roots = @($fileEntries | ForEach-Object { ($_.FullName -replace '\\\\','/').Split('/')[0] } | Sort-Object -Unique)
  $stripRoot = $false
  if ($roots.Count -eq 1 -and -not [string]::IsNullOrWhiteSpace($roots[0]) -and $roots[0] -ne '.' -and $roots[0] -ne '..' -and -not $roots[0].Contains(':')) {
    $rootPrefix = $roots[0] + '/'
    $allUnderRoot = $true
    foreach ($entry in $fileEntries) {
      $norm = $entry.FullName -replace '\\\\','/'
      if (-not $norm.StartsWith($rootPrefix, [System.StringComparison]::Ordinal)) {
        $allUnderRoot = $false
        break
      }
    }
    $stripRoot = $allUnderRoot
  }

  $plan = New-Object System.Collections.Generic.List[object]
  foreach ($entry in $fileEntries) {
    $targetPath = $null
    $rel = $entry.FullName -replace '\\\\','/'
    if ($stripRoot) {
      $rel = $rel.Substring($roots[0].Length + 1)
    }
    if ([string]::IsNullOrWhiteSpace($rel)) {
      throw "Refusing empty extracted path for entry: $($entry.FullName)"
    }
    $targetPath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destRoot, $rel))
    if (-not $targetPath -or -not $targetPath.StartsWith($destRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "Refusing unsafe archive entry outside destination: $($entry.FullName)"
    }
    $plan.Add([PSCustomObject]@{ Entry = $entry; TargetPath = $targetPath })
  }

  $extractedBytes = [int64]0
  $buffer = New-Object byte[] 262144
  foreach ($item in $plan) {
    $parent = [System.IO.Path]::GetDirectoryName($item.TargetPath)
    if ($parent) { [System.IO.Directory]::CreateDirectory($parent) | Out-Null }
    $inStream = $item.Entry.Open()
    try {
      $outStream = [System.IO.File]::Open($item.TargetPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      try {
        while (($read = $inStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
          $extractedBytes += [int64]$read
          if ($extractedBytes -gt $maxTotalBytes) {
            throw "Archive exceeded maximum uncompressed size limit during extraction."
          }
          $outStream.Write($buffer, 0, $read)
        }
      } finally {
        $outStream.Dispose()
      }
    } finally {
      $inStream.Dispose()
    }
  }
} finally {
  $archive.Dispose()
}
`;
  try {
    execFileSync(getWindowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        KARTA_ZIP_PATH: zipPath,
        KARTA_ZIP_DEST: destDir,
        KARTA_ZIP_MAX_ENTRIES: String(maxEntries),
        KARTA_ZIP_MAX_BYTES: String(maxTotalBytes),
      },
      windowsHide: true,
    });
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err && err.stderr
        ? String(err.stderr).trim()
        : "";
    const detail = stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("At line:") && !line.startsWith("+ "));
    throw new Error(
      `Failed to extract ${path.basename(zipPath)}: ${detail || (err instanceof Error ? err.message : String(err))}`,
    );
  }
}

export async function downloadAndInstallLlamaZip(
  variant: "cpu" | "vulkan",
  options: {
    binDir?: string;
    onProgress?: (progress: DownloadProgress) => void;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<{ binaryPath: string; tag: string; assetName: string }> {
  if (process.platform !== "win32") {
    throw new Error("Direct llama.cpp zip install is supported on Windows only.");
  }

  const binDir = options.binDir ?? getDefaultBinDir();
  const asset = await findLatestLlamaWindowsAsset(variant, {
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
  const zipPath = path.join(binDir, asset.name);

  try {
    await downloadFileWithProgress(asset.downloadUrl, zipPath, {
      onProgress: options.onProgress,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
    });
    if (options.signal?.aborted) {
      throw createAbortError("Download cancelled");
    }
    extractZipSafeWindows(zipPath, binDir);
  } finally {
    try {
      if (fs.existsSync(zipPath)) {
        fs.rmSync(zipPath, { force: true });
      }
    } catch {
      // Best-effort temp archive cleanup.
    }
  }

  const binaryPath = path.join(binDir, "llama-server.exe");
  if (!isRegularFile(binaryPath)) {
    throw new Error(`Archive ${asset.name} extracted, but llama-server.exe was not found in ${binDir}.`);
  }

  return { binaryPath, tag: asset.tag, assetName: asset.name };
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}
