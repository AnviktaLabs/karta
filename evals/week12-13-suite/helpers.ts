import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sha256Hex(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function sha256File(filePath: string): string {
  return sha256Hex(fs.readFileSync(filePath));
}

export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

export function getRealAppDataKartaPath(): string {
  const appData =
    process.env["APPDATA"] ?? path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "Karta");
}

export interface DirSnapshot {
  exists: boolean;
  signature: string;
}

export function snapshotDirState(dirPath: string): DirSnapshot {
  if (!fs.existsSync(dirPath)) {
    return { exists: false, signature: "absent" };
  }
  try {
    const entries = fs
      .readdirSync(dirPath, { withFileTypes: true })
      .map((e) => {
        const full = path.join(dirPath, e.name);
        const st = fs.statSync(full);
        return `${e.name}:${e.isDirectory() ? "d" : "f"}:${st.size}:${Math.floor(st.mtimeMs)}`;
      })
      .sort()
      .join("|");
    return { exists: true, signature: entries };
  } catch {
    return { exists: true, signature: "unreadable" };
  }
}

export function isPidAlive(pid: number | null | undefined): boolean {
  if (pid === null || pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

export async function waitForPidsToExit(
  pids: readonly number[],
  timeoutMs: number,
  pollIntervalMs = 50,
): Promise<{ allExited: boolean; survivingPids: number[]; elapsedMs: number }> {
  const uniquePids = Array.from(
    new Set(pids.filter((p) => Number.isInteger(p) && p > 0)),
  );
  const started = Date.now();
  const deadline = started + timeoutMs;

  while (true) {
    const alive = uniquePids.filter((p) => isPidAlive(p));
    if (alive.length === 0) {
      return {
        allExited: true,
        survivingPids: [],
        elapsedMs: Date.now() - started,
      };
    }
    if (Date.now() >= deadline) {
      return {
        allExited: false,
        survivingPids: alive,
        elapsedMs: Date.now() - started,
      };
    }
    await sleep(pollIntervalMs);
  }
}

export function listPidsMatching(
  imageName: string,
  commandLinePattern?: string,
): number[] {
  try {
    const safeImage = imageName.replace(/'/g, "''");
    const psCmd = commandLinePattern
      ? `Get-CimInstance Win32_Process -Filter "Name='${safeImage}'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match '${commandLinePattern.replace(/'/g, "''")}' } | ForEach-Object { $_.ProcessId }`
      : `Get-Process -Name '${safeImage.replace(/\.exe$/i, "")}' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }`;
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psCmd],
      { encoding: "utf8", windowsHide: true, timeout: 10_000 },
    ).trim();
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .map((line) => Number.parseInt(line.trim(), 10))
      .filter((pid) => Number.isFinite(pid) && pid > 0);
  } catch {
    return [];
  }
}

export function countProcessesMatching(
  imageName: string,
  commandLinePattern?: string,
): number {
  return listPidsMatching(imageName, commandLinePattern).length;
}

export function listKartaScheduledTasks(prefix = "Karta"): string[] {
  try {
    const safePrefix = prefix.replace(/'/g, "''");
    const psCmd = `$tasks = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like '*${safePrefix}*' }; $tasks | ForEach-Object { $_.TaskName }`;
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psCmd],
      { encoding: "utf8", windowsHide: true, timeout: 10_000 },
    ).trim();
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  } catch {
    return [];
  }
}

export const CLOUD_API_KEY_ENV_VARS: readonly string[] = [
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "TOGETHER_API_KEY",
  "LITELLM_KEY",
  "LITELLM_API_KEY",
  "TELEGRAM_BOT_TOKEN",
  "KARTA_TELEGRAM_BOT_TOKEN",
];

export function createZeroKeyEnv(
  tempAppDataDir: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLOUD_API_KEY_ENV_VARS) {
    delete env[key];
  }
  env["APPDATA"] = tempAppDataDir;
  env["LOCALAPPDATA"] = path.join(tempAppDataDir, "Local");
  env["KARTA_APPDATA_DIR"] = path.join(tempAppDataDir, "Karta");
  for (const [k, v] of Object.entries(extra)) {
    env[k] = v;
  }
  return env;
}

export interface SecretLeakScanResult {
  leaked: boolean;
  totalMatches: number;
  variantsMatched: string[];
}

export function scanForSecretLeaks(
  haystack: string | Buffer,
  secret: string,
): SecretLeakScanResult {
  const variants = new Map<string, string>();
  const add = (name: string, val: string) => {
    if (val.length >= 4 && !Array.from(variants.values()).includes(val)) {
      variants.set(name, val);
    }
  };
  add("exact", secret);
  add("trimmed", secret.trim());
  try {
    add("uri", encodeURIComponent(secret));
  } catch {
    // ignore
  }
  add("json", JSON.stringify(secret).slice(1, -1));
  add("base64", Buffer.from(secret, "utf8").toString("base64"));

  let totalMatches = 0;
  const variantsMatched: string[] = [];

  if (typeof haystack === "string") {
    for (const [name, val] of variants.entries()) {
      let pos = 0;
      let count = 0;
      while ((pos = haystack.indexOf(val, pos)) !== -1) {
        count += 1;
        pos += val.length;
      }
      if (count > 0) {
        totalMatches += count;
        variantsMatched.push(`${name}:${count}`);
      }
    }
  } else {
    for (const [name, val] of variants.entries()) {
      for (const enc of ["utf8", "utf16le"] as const) {
        const needle = Buffer.from(val, enc);
        let pos = 0;
        let count = 0;
        while (needle.length > 0 && (pos = haystack.indexOf(needle, pos)) !== -1) {
          count += 1;
          pos += needle.length;
        }
        if (count > 0) {
          totalMatches += count;
          variantsMatched.push(`${name}_${enc}:${count}`);
        }
      }
    }
  }

  return {
    leaked: totalMatches > 0,
    totalMatches,
    variantsMatched,
  };
}

export interface ExternalAssetRef {
  attr: string;
  url: string;
}

/**
 * Extracts any external (non-loopback, non-relative, non-data) URLs from HTML/CSS
 * attributes (`src`, `href`, `action`, `url(...)`, `@import`) to verify mock portals
 * make zero external CDN/font/script requests.
 */
export function findExternalAssetUrlsInHtml(html: string): ExternalAssetRef[] {
  const found: ExternalAssetRef[] = [];
  const isExternal = (rawUrl: string): boolean => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith("//")) return true;
    if (!/^https?:\/\//i.test(trimmed)) return false;
    try {
      const u = new URL(trimmed);
      const host = u.hostname.toLowerCase();
      return !(
        host === "127.0.0.1" ||
        host === "localhost" ||
        host === "::1" ||
        host === "[::1]"
      );
    } catch {
      return true;
    }
  };

  // Match resource-loading HTML tags and CSS url()/@import references.
  const resourceTagAttrRe =
    /<(script|link|img|iframe|audio|video|source|embed|object)\b[^>]*?\b(src|href|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = resourceTagAttrRe.exec(html)) !== null) {
    const tag = m[1]!.toLowerCase();
    const attr = m[2]!.toLowerCase();
    const url = m[3] ?? m[4] ?? m[5] ?? "";
    if (isExternal(url)) {
      found.push({ attr: `${tag}.${attr}`, url });
    }
  }

  const cssUrlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi;
  while ((m = cssUrlRe.exec(html)) !== null) {
    const url = m[1] ?? m[2] ?? m[3] ?? "";
    if (isExternal(url)) {
      found.push({ attr: "css.url", url });
    }
  }

  const cssImportRe = /@import\s+(?:url\()?\s*(?:"([^"]*)"|'([^']*)')/gi;
  while ((m = cssImportRe.exec(html)) !== null) {
    const url = m[1] ?? m[2] ?? "";
    if (isExternal(url)) {
      found.push({ attr: "css.@import", url });
    }
  }

  return found;
}

export interface GitBinaryHygieneResult {
  passed: boolean;
  trackedForbidden: string[];
  statusForbidden: string[];
}

const FORBIDDEN_GIT_EXT_RE = /\.(wav|gguf|onnx|sqlite|sqlite-wal|sqlite-shm)$/i;

/**
 * Verifies zero tracked or unignored `.wav`, `.gguf`, `.onnx`, or `.sqlite` files
 * exist in `git ls-files` or `git status --porcelain -uall`.
 */
export function checkGitBinaryHygiene(repoRoot: string): GitBinaryHygieneResult {
  const lsOut = execFileSync("git", ["-C", repoRoot, "ls-files"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  const trackedForbidden = lsOut
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && FORBIDDEN_GIT_EXT_RE.test(l));

  const statusOut = execFileSync(
    "git",
    ["-C", repoRoot, "status", "--porcelain", "-uall"],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    },
  );
  const statusForbidden = statusOut
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => {
      // Porcelain format: "XY path" or "XY old -> new"
      const pathPart = l.slice(2).trim();
      const arrowIdx = pathPart.indexOf(" -> ");
      return arrowIdx >= 0 ? pathPart.slice(arrowIdx + 4) : pathPart;
    })
    .filter((p) => FORBIDDEN_GIT_EXT_RE.test(p));

  return {
    passed: trackedForbidden.length === 0 && statusForbidden.length === 0,
    trackedForbidden,
    statusForbidden,
  };
}

export interface CommandExecutionResult {
  command: string;
  args: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export function runCommandAsync(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
): Promise<CommandExecutionResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? 120_000;
    const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: needsShell,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        command,
        args,
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout,
        stderr,
        durationMs: Date.now() - started,
        timedOut,
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        command,
        args,
        exitCode: 1,
        stdout,
        stderr: `${stderr}\n${err.message}`,
        durationMs: Date.now() - started,
        timedOut,
      });
    });
  });
}

export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

export function summarizeCommandOutput(stdout: string, stderr: string): string {
  const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("Load Node-API ["));
  const interesting = lines.filter((l) =>
    /test result:|Tests\s+\d+|Test Files\s+\d+|passed in \d|built in|failed/i.test(l),
  );
  const pick = interesting.length > 0 ? interesting.slice(-3) : lines.slice(-2);
  return pick.join(" | ").slice(0, 240);
}
