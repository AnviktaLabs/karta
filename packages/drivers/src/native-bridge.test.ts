import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  DESKTOP_LOCKED_RPC_ERROR_CODE,
  type NativeHostRestartEvent,
} from "@anvikta-labs/karta-shared";
import {
  DesktopDriver,
  DesktopLockedError,
  NativeHostClient,
  NativeHostCrashError,
  NativeHostRpcError,
  NativeJobObject,
  NativeRedactor,
  NativeSandbox,
  NativeVault,
  getCurrentUserSid,
  isNativeAddonAvailable,
  resolveNativeHostBinaryPath,
} from "./index.js";

// ============================================================================
// Minimal PNG Encoder/Decoder Helpers for Pixel-Exact Blackout Assertions
// ============================================================================

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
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

function createSolidRgbaPng(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number],
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const p = rowStart + 1 + x * 4;
      raw[p] = rgba[0];
      raw[p + 1] = rgba[1];
      raw[p + 2] = rgba[2];
      raw[p + 3] = rgba[3];
    }
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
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

function decodePngRgba(pngBytes: Buffer): {
  width: number;
  height: number;
  getPixel(x: number, y: number): [number, number, number, number];
} {
  if (pngBytes.subarray(0, 8).compare(PNG_SIGNATURE) !== 0) {
    throw new Error("Invalid PNG signature.");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatParts: Buffer[] = [];

  while (offset + 8 <= pngBytes.length) {
    const length = pngBytes.readUInt32BE(offset);
    const type = pngBytes.subarray(offset + 4, offset + 8).toString("ascii");
    const data = pngBytes.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!bpp) {
    throw new Error(`Unsupported PNG colorType=${colorType} in test decoder.`);
  }

  const inflated = inflateSync(Buffer.concat(idatParts));
  const rowBytes = width * bpp;
  const pixels = Buffer.alloc(height * rowBytes);

  for (let y = 0; y < height; y += 1) {
    const srcOffset = y * (rowBytes + 1);
    const filter = inflated[srcOffset]!;
    const dstOffset = y * rowBytes;

    for (let i = 0; i < rowBytes; i += 1) {
      const rawByte = inflated[srcOffset + 1 + i]!;
      const left = i >= bpp ? pixels[dstOffset + i - bpp]! : 0;
      const up = y > 0 ? pixels[dstOffset - rowBytes + i]! : 0;
      const upLeft =
        y > 0 && i >= bpp ? pixels[dstOffset - rowBytes + i - bpp]! : 0;

      let recon: number;
      switch (filter) {
        case 0:
          recon = rawByte;
          break;
        case 1:
          recon = (rawByte + left) & 0xff;
          break;
        case 2:
          recon = (rawByte + up) & 0xff;
          break;
        case 3:
          recon = (rawByte + ((left + up) >> 1)) & 0xff;
          break;
        case 4:
          recon = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG filter=${filter}`);
      }
      pixels[dstOffset + i] = recon;
    }
  }

  return {
    width,
    height,
    getPixel(x: number, y: number): [number, number, number, number] {
      const idx = y * rowBytes + x * bpp;
      if (bpp === 4) {
        return [
          pixels[idx]!,
          pixels[idx + 1]!,
          pixels[idx + 2]!,
          pixels[idx + 3]!,
        ];
      }
      return [pixels[idx]!, pixels[idx + 1]!, pixels[idx + 2]!, 255];
    },
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isProcessAlive(pid);
}

// ============================================================================
// Live Rust Native Addon Integration Tests (`karta-native.node`)
// ============================================================================

describe("NativeVault (live DPAPI + Windows Credential Manager)", () => {
  it("stores, resolves bound targets, hard-refuses unbound targets, manages API keys, and cleans up isolated namespace", () => {
    expect(isNativeAddonAvailable()).toBe(true);
    const sid = getCurrentUserSid();
    expect(sid).toMatch(/^S-1-5-/);

    const ns = `karta-test-${randomUUID()}/vault/`;
    const vault = new NativeVault(ns);
    const canary = `KartaCanary#${randomUUID().slice(0, 8)}!`;

    try {
      vault.setSecret("irctc_pass", canary, [
        "*.irctc.co.in",
        "127.0.0.1:18443",
        "app:powershell.exe",
      ]);

      // Metadata listing NEVER leaks the secret value
      const entries = vault.listEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.key).toBe("irctc_pass");
      expect(entries[0]?.allowedTargets).toContain("*.irctc.co.in");
      expect(JSON.stringify(entries)).not.toContain(canary);
      expect(vault.hasKey("irctc_pass")).toBe(true);

      // Bound origin / domain / app MUST succeed
      const okDomain = vault.resolveForTarget(
        "irctc_pass",
        "https://www.irctc.co.in/nget/train-search",
      );
      expect(okDomain.allowed).toBe(true);
      expect(okDomain.value).toBe(canary);

      const okLoopback = vault.resolveForTarget(
        "irctc_pass",
        "http://127.0.0.1:18443/login",
      );
      expect(okLoopback.allowed).toBe(true);
      expect(okLoopback.value).toBe(canary);

      const okApp = vault.resolveForTarget("irctc_pass", "app:powershell.exe");
      expect(okApp.allowed).toBe(true);
      expect(okApp.value).toBe(canary);

      // Unbound origin / wrong port / wrong app MUST be hard-refused
      const evilOrigin = vault.resolveForTarget(
        "irctc_pass",
        "https://evil-phish.example.com/steal",
      );
      expect(evilOrigin.allowed).toBe(false);
      expect(evilOrigin.value).toBeUndefined();
      expect(evilOrigin.reason).toBe("target_not_allowed");

      const wrongPort = vault.resolveForTarget(
        "irctc_pass",
        "http://127.0.0.1:19999/steal",
      );
      expect(wrongPort.allowed).toBe(false);
      expect(wrongPort.value).toBeUndefined();

      const wrongApp = vault.resolveForTarget("irctc_pass", "app:notepad.exe");
      expect(wrongApp.allowed).toBe(false);
      expect(wrongApp.value).toBeUndefined();

      // Over-broad wildcard binding like *.com MUST be rejected
      expect(() =>
        vault.setSecret("bad_wildcard", "TopSecret#99", ["*.com"]),
      ).toThrow();

      // API key round-trip
      vault.setApiKey("google", "AIza-Test-Canary-Key-12345");
      expect(vault.getApiKey("google")).toBe("AIza-Test-Canary-Key-12345");
      expect(vault.listApiKeyProviders()).toEqual(["google"]);
      expect(vault.deleteApiKey("google")).toBe(true);
      expect(vault.getApiKey("google")).toBeNull();

      // Explicit secret deletion
      expect(vault.deleteSecret("irctc_pass")).toBe(true);
      expect(vault.hasKey("irctc_pass")).toBe(false);
      expect(vault.listEntries()).toHaveLength(0);
    } finally {
      vault.clearNamespace();
    }
  });
});

describe("NativeRedactor (live Rust text + PNG bounding-box pixel blackout)", () => {
  it("redacts exact, URL-encoded, and JSON-escaped secret variants in text", () => {
    const secret = "S3cr3t/Pass+Val!99";
    const encoded = encodeURIComponent(secret);
    const input = `raw=${secret} url=${encoded} json="${secret.replace(/\//g, "\\/")}"`;

    const res = NativeRedactor.redactText(input, { login_pw: secret });
    expect(res.redactedCount).toBeGreaterThanOrEqual(2);
    expect(res.matchedKeys).toContain("login_pw");
    expect(res.text).toContain("[vault:login_pw]");
    expect(res.text).not.toContain(secret);
    expect(res.text).not.toContain(encoded);
  });

  it("blacks out secret field bounding box pixels to solid RGB (0, 0, 0) in PNG", () => {
    const inputPng = createSolidRgbaPng(32, 32, [220, 45, 90, 255]);
    const redactedPng = NativeRedactor.redactPngBboxes(inputPng, [
      { x: 6, y: 8, width: 12, height: 10 },
    ]);

    const decoded = decodePngRgba(redactedPng);
    expect(decoded.width).toBe(32);
    expect(decoded.height).toBe(32);

    // Every pixel inside the target bounding box MUST be solid black (0, 0, 0, 255)
    for (let y = 8; y < 18; y += 1) {
      for (let x = 6; x < 18; x += 1) {
        expect(decoded.getPixel(x, y)).toEqual([0, 0, 0, 255]);
      }
    }

    // Pixels outside the bounding box remain untouched
    expect(decoded.getPixel(0, 0)).toEqual([220, 45, 90, 255]);
    expect(decoded.getPixel(31, 31)).toEqual([220, 45, 90, 255]);
  });
});

describe("NativeSandbox & NativeJobObject (live Restricted Token + zero-orphan kill)", () => {
  it("runs a direct executable under a restricted token and Job Object, capturing stdout cleanly", () => {
    const res = NativeSandbox.run(
      process.execPath,
      ["-e", "process.stdout.write('karta-sandbox-ok')"],
      { timeoutMs: 8_000 },
    );

    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.restrictedTokenUsed).toBe(true);
    expect(res.jobObjectUsed).toBe(true);
    expect(res.stdout).toBe("karta-sandbox-ok");
  });

  it("enforces timeout on runaway processes and leaves 0 orphan child processes", async () => {
    const res = NativeSandbox.run(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)"],
      { timeoutMs: 600 },
    );

    expect(res.timedOut).toBe(true);
    expect(res.jobObjectUsed).toBe(true);
    if (res.pid) {
      expect(await waitForProcessExit(res.pid, 3_000)).toBe(true);
    }
  });

  it("terminates assigned child process immediately when NativeJobObject closes (KILL_ON_JOB_CLOSE)", async () => {
    const job = NativeJobObject.create();
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const pid = child.pid!;
    expect(pid).toBeGreaterThan(0);

    try {
      job.assignPid(pid);
      expect(isProcessAlive(pid)).toBe(true);

      // Closing the Job Object handle MUST kill the assigned process via KILL_ON_JOB_CLOSE
      job.close();
      expect(job.isClosed).toBe(true);
      expect(await waitForProcessExit(pid, 4_000)).toBe(true);
    } finally {
      if (!job.isClosed) job.close();
      if (isProcessAlive(pid)) {
        try {
          child.kill();
        } catch {
          // Ignore.
        }
      }
    }
  });
});

describe("DesktopDriver locked-PC guard (§1.1)", () => {
  it("refuses desktop UIA actions with exact Hinglish reply when PC is locked while still allowing runSandboxed", async () => {
    const driver = new DesktopDriver({
      sessionStateProvider: () => ({
        unlocked: false,
        sessionId: 1,
        isInteractive: false,
        reason: "OpenInputDesktop failed (desktop locked)",
        messageHinglish: DESKTOP_LOCKED_MESSAGE_HINGLISH,
      }),
    });

    const clickRes = await driver.click("@u1");
    expect(clickRes.ok).toBe(false);
    expect(clickRes.locked).toBe(true);
    expect(clickRes.errorCode).toBe(DESKTOP_LOCKED_RPC_ERROR_CODE);
    expect(clickRes.error).toBe(DESKTOP_LOCKED_MESSAGE_HINGLISH);

    const typeRes = await driver.type("@u2", "hello");
    expect(typeRes.ok).toBe(false);
    expect(typeRes.locked).toBe(true);
    expect(typeRes.error).toBe(DESKTOP_LOCKED_MESSAGE_HINGLISH);

    await expect(driver.observe()).rejects.toThrow(DesktopLockedError);
    await expect(driver.observe()).rejects.toThrow(
      DESKTOP_LOCKED_MESSAGE_HINGLISH,
    );
    await expect(driver.captureScreenshot()).rejects.toThrow(
      DESKTOP_LOCKED_MESSAGE_HINGLISH,
    );

    // §1.1: Sandboxed shell commands MUST still run even when the PC is locked
    const sb = driver.runSandboxed(
      process.execPath,
      ["-e", "process.stdout.write('locked-shell-ok')"],
      { timeoutMs: 8_000 },
    );
    expect(sb.exitCode).toBe(0);
    expect(sb.stdout).toBe("locked-shell-ok");
  });
});

// ============================================================================
// Live `karta-native-host.exe` + Named Pipe DACL + Watchdog Recovery Tests
// ============================================================================

interface GatewaySessionManagerLike {
  pairSession(opts: {
    sessionId?: string;
    userId: string;
    channel?: "telegram" | "tauri-pipe";
  }): { sessionId: string; paired: boolean; connected: boolean };
  receiveMessage(sessionId: string, text: string): { id: string; text: string };
  sendReply(
    sessionId: string,
    text: string,
  ): Promise<{ id: string; text: string }>;
  getSession(sessionId: string):
    | {
        paired: boolean;
        connected: boolean;
        inboundCount: number;
        outboundCount: number;
        systemNoticeCount: number;
        droppedMessageCount: number;
      }
    | undefined;
  attachNativeHostEvents(emitter: NativeHostClient): () => void;
  getHealth(): {
    status: string;
    activeSessionCount: number;
    totalDroppedMessages: number;
    nativeHostState: string;
    nativeHostRestartCount: number;
    lastHostPipe: string | null;
  };
}

async function loadGatewaySessionManager(): Promise<
  new () => GatewaySessionManagerLike
> {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const distPath = path.resolve(thisDir, "../../gateway/dist/index.js");
  const srcPath = path.resolve(thisDir, "../../gateway/src/index.ts");
  const target = fs.existsSync(distPath) ? distPath : srcPath;
  const mod = (await import(pathToFileURL(target).href)) as {
    GatewaySessionManager: new () => GatewaySessionManagerLike;
  };
  return mod.GatewaySessionManager;
}

describe("NativeHostClient & DesktopDriver (live karta-native-host.exe)", () => {
  it("verifies current-user SID DACL, MTA COM thread, session state, UIA windows, gated debug.crash, zero stdout, and zero orphans on stop", async () => {
    const hostBinary = resolveNativeHostBinaryPath();
    expect(fs.existsSync(hostBinary)).toBe(true);

    const driver = new DesktopDriver({
      allowTestHooks: false,
      verifyPipeDaclOnConnect: true,
    });
    const host = driver.getHostClient();

    let hostPid = 0;
    try {
      await driver.start();

      const health = driver.getHostHealth();
      expect(health.status).toBe("ready");
      expect(health.connected).toBe(true);
      expect(health.uiaThreadMta).toBe(true);
      expect(health.pid).toBeGreaterThan(0);
      expect(health.pipeName).toMatch(/^\\\\\.\\pipe\\karta-host-[0-9a-f-]+$/i);
      hostPid = health.pid!;

      // Live kernel DACL verification recorded right before connecting
      const dacl = host.getLastPipeDaclVerification();
      expect(dacl).not.toBeNull();
      expect(dacl?.currentUserOnly).toBe(true);
      expect(dacl?.daclProtected).toBe(true);
      expect(dacl?.currentUserSid).toBe(getCurrentUserSid());
      expect(dacl?.allowedSids).toEqual([getCurrentUserSid()]);

      // host.ping proves dedicated MTA COM thread
      const ping = await host.ping();
      expect(ping.ok).toBe(true);
      expect(ping.uiaThreadMta).toBe(true);
      expect(ping.pid).toBe(hostPid);
      expect(ping.pipe).toBe(health.pipeName);

      // desktop.session_state works live
      const session = await driver.getSessionState();
      expect(typeof session.unlocked).toBe("boolean");
      expect(session.sessionId).toBeGreaterThanOrEqual(0);

      // uia.list_windows works live when interactive desktop is unlocked
      if (session.unlocked) {
        const windows = await driver.listWindows();
        expect(Array.isArray(windows)).toBe(true);
      }

      // debug.crash MUST be strictly refused (-32601) without --allow-test-hooks
      await expect(host.call("debug.crash")).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof NativeHostRpcError && err.code === -32601,
      );

      // Host must emit ZERO stdout bytes (all readiness/logs go to stderr)
      expect(host.getUnexpectedStdout()).toBe("");
    } finally {
      await driver.stop();
    }

    expect(driver.getHostHealth().status).toBe("stopped");
    expect(await waitForProcessExit(hostPid, 4_000)).toBe(true);
  });

  it("recovers from a REAL karta-native-host.exe crash (debug.crash) on a brand-new DACL-verified pipe while keeping GatewaySessionManager 100% alive with 0 dropped messages", async () => {
    const GatewaySessionManager = await loadGatewaySessionManager();
    const ns = `karta-test-${randomUUID()}/vault/`;
    const vault = new NativeVault(ns);
    const canary = `HostCrashCanary#${randomUUID().slice(0, 8)}!`;
    vault.setSecret("crash_canary", canary, ["app:powershell.exe"]);

    const gateway = new GatewaySessionManager();
    const tg = gateway.pairSession({
      sessionId: "telegram:crash-test-user",
      userId: "crash-test-user",
      channel: "telegram",
    });

    const host = new NativeHostClient({
      vaultNamespace: ns,
      allowTestHooks: true,
      verifyPipeDaclOnConnect: true,
      restartBackoffBaseMs: 30,
      maxConsecutiveCrashes: 3,
    });

    const detachGateway = gateway.attachNativeHostEvents(host);
    const restartedEvents: NativeHostRestartEvent[] = [];
    const restartedPromise = new Promise<NativeHostRestartEvent>((resolve) => {
      host.once("host_restarted", (evt: NativeHostRestartEvent) => {
        restartedEvents.push(evt);
        resolve(evt);
      });
    });

    let oldPid = 0;
    let newPid = 0;

    try {
      await host.start();
      const oldPipe = host.getPipeName()!;
      oldPid = host.getPid()!;
      expect(oldPipe).toMatch(/^\\\\\.\\pipe\\karta-host-[0-9a-f-]+$/i);
      expect(oldPid).toBeGreaterThan(0);

      // Register a redaction key (name only over IPC) so watchdog replays it on respawn
      await host.registerRedactionKey("crash_canary");

      // Pre-crash Telegram messages
      gateway.receiveMessage(tg.sessionId, "Notepad kholo");
      await gateway.sendReply(tg.sessionId, "Desktop task start kar raha hoon.");

      // Trigger a REAL native process crash (`debug.crash` exits with code 139 mid-flight)
      let crashError: unknown;
      try {
        await host.triggerTestCrash();
      } catch (err) {
        crashError = err;
      }

      expect(crashError).toBeInstanceOf(NativeHostCrashError);
      const typedCrash = crashError as NativeHostCrashError;
      expect(typedCrash.previousPipe).toBe(oldPipe);
      expect(typedCrash.previousPid).toBe(oldPid);
      expect(typedCrash.exitCode).toBe(139);

      // During crash/recovery, Telegram session MUST stay connected and drop 0 messages
      gateway.receiveMessage(tg.sessionId, "Kya hua? Browser chal raha hai?");
      await gateway.sendReply(tg.sessionId, "Haan, Telegram aur browser active hain.");

      // Wait for watchdog auto-recovery on a BRAND-NEW pipe UUID
      const restartEvt = await restartedPromise;
      expect(restartEvt.previousPipe).toBe(oldPipe);
      expect(restartEvt.newPipe).not.toBe(oldPipe);
      expect(restartEvt.newPipe).toMatch(
        /^\\\\\.\\pipe\\karta-host-[0-9a-f-]+$/i,
      );
      expect(restartEvt.previousPid).toBe(oldPid);
      expect(restartEvt.newPid).not.toBe(oldPid);
      expect(restartEvt.restartCount).toBe(1);
      newPid = restartEvt.newPid;

      // Old crashed process MUST be completely gone
      expect(await waitForProcessExit(oldPid, 4_000)).toBe(true);

      // BOTH the pre-crash pipe AND the fresh post-crash pipe passed live kernel DACL verification!
      const daclHistory = host.getPipeDaclVerifications();
      expect(daclHistory.length).toBe(2);
      expect(daclHistory[0]?.pipePath).toBe(oldPipe);
      expect(daclHistory[0]?.currentUserOnly).toBe(true);
      expect(daclHistory[1]?.pipePath).toBe(restartEvt.newPipe);
      expect(daclHistory[1]?.currentUserOnly).toBe(true);

      // Subsequent host.ping on the fresh pipe succeeds with MTA COM thread
      const postPing = await host.ping();
      expect(postPing.ok).toBe(true);
      expect(postPing.uiaThreadMta).toBe(true);
      expect(postPing.pipe).toBe(restartEvt.newPipe);
      expect(postPing.pid).toBe(newPid);

      // Redaction key stayed tracked and was re-registered on respawn
      expect(host.getRegisteredRedactionKeys()).toContain("crash_canary");

      // Post-crash Telegram messages continue uninterrupted
      gateway.receiveMessage(tg.sessionId, "Ab dobara try karo");
      await gateway.sendReply(tg.sessionId, "Done — fresh native host ready hai.");

      const tgState = gateway.getSession(tg.sessionId);
      expect(tgState?.paired).toBe(true);
      expect(tgState?.connected).toBe(true);
      expect(tgState?.inboundCount).toBe(3);
      expect(tgState?.outboundCount).toBe(3);
      expect(tgState?.systemNoticeCount).toBeGreaterThanOrEqual(2); // crash + restarted notices
      expect(tgState?.droppedMessageCount).toBe(0);

      const gwHealth = gateway.getHealth();
      expect(gwHealth.status).toBe("ok");
      expect(gwHealth.activeSessionCount).toBe(1);
      expect(gwHealth.totalDroppedMessages).toBe(0);
      expect(gwHealth.nativeHostState).toBe("ready");
      expect(gwHealth.nativeHostRestartCount).toBe(1);
      expect(gwHealth.lastHostPipe).toBe(restartEvt.newPipe);
      expect(restartedEvents).toHaveLength(1);
    } finally {
      detachGateway();
      await host.stop();
      vault.clearNamespace();
    }

    // Zero orphan processes after stop()
    if (newPid > 0) {
      expect(await waitForProcessExit(newPid, 4_000)).toBe(true);
    }
  });

  it("stops retrying cleanly with bounded backoff when host binary crashes repeatedly past maxConsecutiveCrashes", async () => {
    const host = new NativeHostClient({
      allowTestHooks: true,
      verifyPipeDaclOnConnect: true,
      maxConsecutiveCrashes: 2,
      restartBackoffBaseMs: 20,
      maxRestartBackoffMs: 40,
    });

    const failedPromise = new Promise<{ reason: string; restartCount: number }>(
      (resolve) => {
        host.once("host_failed", resolve);
      },
    );

    const spawnedPids: number[] = [];
    try {
      await host.start();
      spawnedPids.push(host.getPid()!);

      // Crash 1 -> recovers (consecutiveCrashCount = 1 <= 2)
      const r1 = new Promise<NativeHostRestartEvent>((resolve) =>
        host.once("host_restarted", resolve),
      );
      await expect(host.triggerTestCrash()).rejects.toBeInstanceOf(
        NativeHostCrashError,
      );
      const evt1 = await r1;
      spawnedPids.push(evt1.newPid);

      // Crash 2 -> recovers (consecutiveCrashCount = 2 <= 2)
      const r2 = new Promise<NativeHostRestartEvent>((resolve) =>
        host.once("host_restarted", resolve),
      );
      await expect(host.triggerTestCrash()).rejects.toBeInstanceOf(
        NativeHostCrashError,
      );
      const evt2 = await r2;
      spawnedPids.push(evt2.newPid);

      // Crash 3 -> exceeds maxConsecutiveCrashes (3 > 2), transitions cleanly to "failed"!
      await expect(host.triggerTestCrash()).rejects.toBeInstanceOf(
        NativeHostCrashError,
      );
      const failEvt = await failedPromise;
      expect(failEvt.reason).toMatch(/Exceeded max consecutive/i);
      expect(host.getHealth().status).toBe("failed");
    } finally {
      await host.stop();
    }

    for (const pid of spawnedPids) {
      expect(await waitForProcessExit(pid, 4_000)).toBe(true);
    }
  });

  it("leaves 0 orphan karta-native-host.exe processes when stop() is called mid-startup or mid-watchdog-recovery", async () => {
    const testNamespace = `karta-stop-race-${randomUUID().slice(0, 8)}/`;

    const listScopedNativeHostPids = (marker: string): number[] => {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process -Filter \"Name='karta-native-host.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:KARTA_TEST_NS_MARKER) } | Select-Object -ExpandProperty ProcessId",
        ],
        {
          encoding: "utf8",
          windowsHide: true,
          env: { ...process.env, KARTA_TEST_NS_MARKER: marker },
        },
      );
      const pids: number[] = [];
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^\d+$/.test(trimmed)) {
          pids.push(Number.parseInt(trimmed, 10));
        }
      }
      return pids;
    };

    expect(listScopedNativeHostPids(testNamespace)).toEqual([]);

    // Case A: stop() called while start() is mid-handshake
    const startupRaceHost = new NativeHostClient({
      vaultNamespace: testNamespace,
      allowTestHooks: false,
      verifyPipeDaclOnConnect: true,
    });
    const startPending = startupRaceHost.start().catch(() => {});
    // Let spawn() kick off and race stop() right during KARTA_HOST_READY / DACL / ping
    await new Promise((r) => setTimeout(r, 15));
    await startupRaceHost.stop();
    await startPending;

    expect(startupRaceHost.getHealth().status).toBe("stopped");
    expect(startupRaceHost.getPid()).toBeNull();

    // Case B: stop() called right in the middle of watchdog crash recovery
    const recoveryRaceHost = new NativeHostClient({
      vaultNamespace: testNamespace,
      allowTestHooks: true,
      verifyPipeDaclOnConnect: true,
      restartBackoffBaseMs: 25,
      maxConsecutiveCrashes: 3,
    });
    await recoveryRaceHost.start();
    const crashedPid = recoveryRaceHost.getPid()!;
    // Sanity-check that our scoped query actually sees the live host spawned by this test
    expect(listScopedNativeHostPids(testNamespace)).toContain(crashedPid);

    await expect(recoveryRaceHost.triggerTestCrash()).rejects.toBeInstanceOf(
      NativeHostCrashError,
    );
    // Let watchdog enter backoff / respawn, then stop() immediately
    await new Promise((r) => setTimeout(r, 35));
    await recoveryRaceHost.stop();

    expect(recoveryRaceHost.getHealth().status).toBe("stopped");
    expect(recoveryRaceHost.getPid()).toBeNull();
    expect(await waitForProcessExit(crashedPid, 4_000)).toBe(true);

    // Wait briefly for OS process table to settle, then verify ZERO host orphans from this test exist
    await new Promise((r) => setTimeout(r, 150));
    const leaked = listScopedNativeHostPids(testNamespace);
    expect(leaked).toEqual([]);
  });
});
