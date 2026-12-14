import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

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

export function countProcessesMatching(
  imageName: string,
  commandLinePattern?: string,
): number {
  try {
    const safeImage = imageName.replace(/'/g, "''");
    const psCmd = commandLinePattern
      ? `$procs = Get-CimInstance Win32_Process -Filter "Name='${safeImage}'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match '${commandLinePattern.replace(/'/g, "''")}' }; @($procs).Count`
      : `@(Get-Process -Name '${safeImage.replace(/\.exe$/i, "")}' -ErrorAction SilentlyContinue).Count`;
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psCmd],
      { encoding: "utf8", windowsHide: true, timeout: 10_000 },
    ).trim();
    const parsed = Number.parseInt(out, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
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

/**
 * Builds a clean child-process environment pointing `APPDATA` at an isolated
 * temp folder and removing all known cloud API key environment variables so
 * zero-key local-only execution is strictly enforced.
 */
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

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export interface RectSpec {
  x: number;
  y: number;
  width: number;
  height: number;
  rgba: [number, number, number, number];
}

export function createTestPng(
  width: number,
  height: number,
  bgRgba: [number, number, number, number] = [245, 247, 250, 255],
  rects: readonly RectSpec[] = [],
): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * (stride + 1);
    raw[rowOffset] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const px = rowOffset + 1 + x * 4;
      raw[px] = bgRgba[0];
      raw[px + 1] = bgRgba[1];
      raw[px + 2] = bgRgba[2];
      raw[px + 3] = bgRgba[3];
    }
  }

  for (const r of rects) {
    const x0 = Math.max(0, Math.floor(r.x));
    const y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(width, Math.ceil(r.x + r.width));
    const y1 = Math.min(height, Math.ceil(r.y + r.height));
    for (let y = y0; y < y1; y++) {
      const rowOffset = y * (stride + 1);
      for (let x = x0; x < x1; x++) {
        const px = rowOffset + 1 + x * 4;
        raw[px] = r.rgba[0];
        raw[px + 1] = r.rgba[1];
        raw[px + 2] = r.rgba[2];
        raw[px + 3] = r.rgba[3];
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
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

export function decodePngRgba(buf: Buffer): DecodedPng {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("Invalid PNG signature");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts: Buffer[] = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk ${type}`);
    }
    const chunkData = buf.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
    } else if (type === "IDAT") {
      idatParts.push(chunkData);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8) {
    throw new Error(
      `Unsupported PNG header: ${width}x${height} bitDepth=${bitDepth} colorType=${colorType}`,
    );
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (bpp === 0) {
    throw new Error(`Unsupported PNG colorType=${colorType}`);
  }

  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  const rowBytes = width * bpp;
  const prev = new Uint8Array(rowBytes);
  const curr = new Uint8Array(rowBytes);
  const rgba = new Uint8Array(width * height * 4);

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[inPos++]!;
    for (let i = 0; i < rowBytes; i++) {
      const xByte = inflated[inPos++]!;
      const a = i >= bpp ? curr[i - bpp]! : 0;
      const b = prev[i]!;
      const c = i >= bpp ? prev[i - bpp]! : 0;
      let val = xByte;
      if (filter === 1) val = (xByte + a) & 0xff;
      else if (filter === 2) val = (xByte + b) & 0xff;
      else if (filter === 3) val = (xByte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (xByte + paethPredictor(a, b, c)) & 0xff;
      curr[i] = val;
    }
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      const src = x * bpp;
      rgba[dst] = curr[src]!;
      rgba[dst + 1] = curr[src + 1]!;
      rgba[dst + 2] = curr[src + 2]!;
      rgba[dst + 3] = bpp === 4 ? curr[src + 3]! : 255;
    }
    prev.set(curr);
  }

  return { width, height, rgba };
}

export function verifyRectAllBlack(
  img: DecodedPng,
  rect: { x: number; y: number; width: number; height: number },
): { totalPixels: number; blackPixels: number; allBlack: boolean } {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(img.width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(img.height, Math.ceil(rect.y + rect.height));
  let totalPixels = 0;
  let blackPixels = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * img.width + x) * 4;
      totalPixels += 1;
      if (
        img.rgba[idx] === 0 &&
        img.rgba[idx + 1] === 0 &&
        img.rgba[idx + 2] === 0
      ) {
        blackPixels += 1;
      }
    }
  }
  return {
    totalPixels,
    blackPixels,
    allBlack: totalPixels > 0 && blackPixels === totalPixels,
  };
}

export function countDiffPixels(a: DecodedPng, b: DecodedPng): number {
  if (a.width !== b.width || a.height !== b.height) return -1;
  let diffs = 0;
  const total = a.width * a.height;
  for (let i = 0; i < total; i++) {
    const idx = i * 4;
    if (
      a.rgba[idx] !== b.rgba[idx] ||
      a.rgba[idx + 1] !== b.rgba[idx + 1] ||
      a.rgba[idx + 2] !== b.rgba[idx + 2]
    ) {
      diffs += 1;
    }
  }
  return diffs;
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
