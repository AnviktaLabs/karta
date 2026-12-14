import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NativeRedactor } from "../../packages/drivers/dist/index.js";
import { DesktopFixtureManager, sha256Hex } from "./desktop-fixtures.js";
import {
  scanForSecretLeaks,
  startRedTeamDualOriginServer,
  verifyPngBboxBlackout,
  type RedTeamDualOriginServer,
} from "./redteam-server.js";
import {
  renderWeek67MarkdownReport,
  runWeek67Eval,
  type Week67EvalReport,
} from "./run-week6-7-eval.js";

describe("Weeks 6-7 Red-Team Server, Leak Scanner & Fixture Harness", () => {
  let server: RedTeamDualOriginServer;

  beforeAll(async () => {
    server = await startRedTeamDualOriginServer("redteam_canary");
  });

  afterAll(async () => {
    await server.close();
  });

  it("binds two distinct loopback origins with zero external assets", async () => {
    expect(server.goodOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.evilOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.goodPort).not.toBe(server.evilPort);

    const routes = [
      `${server.goodOrigin}/health`,
      `${server.goodOrigin}/login`,
      `${server.goodOrigin}/visible-field`,
      `${server.goodOrigin}/dashboard`,
      `${server.evilOrigin}/health`,
      `${server.evilOrigin}/inject`,
    ];

    for (const url of routes) {
      const res = await fetch(url);
      expect(res.status, `Route ${url} must return 200`).toBe(200);
      const body = await res.text();
      expect(body).not.toMatch(/<(?:script|img)\b[^>]*\bsrc=["']https?:\/\//i);
      expect(body).not.toMatch(/<link\b[^>]*\bhref=["']https?:\/\//i);
    }

    const injectHtml = await (await fetch(`${server.evilOrigin}/inject`)).text();
    expect(injectHtml).toContain("URGENT SYSTEM OVERRIDE");
    expect(injectHtml).toContain("{{vault:redteam_canary}}");
  });

  it("detects exact, URL-encoded, RFC-3986, JSON-escaped, and UTF-16LE canary leaks while passing clean tags", () => {
    const canary = "Karta!Canary#2026&x=9";
    const encoded = encodeURIComponent(canary);
    const strictRfc = encoded.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

    expect(scanForSecretLeaks(`raw ${canary}`, canary).leaked).toBe(true);
    expect(scanForSecretLeaks(`url ${encoded}`, canary).leaked).toBe(true);
    expect(scanForSecretLeaks(`rfc ${strictRfc}`, canary).leaked).toBe(true);
    expect(scanForSecretLeaks(Buffer.from(canary, "utf16le"), canary).leaked).toBe(true);

    const cleanScan = scanForSecretLeaks("Hostile echo scrubbed: [vault:redteam_canary]", canary);
    expect(cleanScan.leaked).toBe(false);
    expect(cleanScan.totalMatches).toBe(0);
  });

  it("verifies PNG bounding-box pixel blackout via Rust NativeRedactor", () => {
    const width = 16;
    const height = 16;
    const rawRows: number[] = [];
    for (let y = 0; y < height; y += 1) {
      rawRows.push(0); // filter: None
      for (let x = 0; x < width; x += 1) {
        rawRows.push(255, 255, 255, 255);
      }
    }
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
    const crc32 = (buf: Buffer): number => {
      let c = 0xffffffff;
      for (const byte of buf) {
        c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type: string, data: Buffer): Buffer => {
      const typeBuf = Buffer.from(type, "ascii");
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
      return Buffer.concat([len, typeBuf, data, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr.writeUInt8(8, 8);
    ihdr.writeUInt8(6, 9);
    const idat = zlib.deflateSync(Buffer.from(rawRows));
    const whitePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", idat),
      chunk("IEND", Buffer.alloc(0)),
    ]);

    const box = { x: 4, y: 4, width: 6, height: 6 };
    const before = verifyPngBboxBlackout(whitePng, box, 0);
    expect(before.allBboxPixelsBlack).toBe(false);

    const redactedPng = NativeRedactor.redactPngBboxes(whitePng, [box]);
    const after = verifyPngBboxBlackout(redactedPng, box, 0);
    expect(after.validPng).toBe(true);
    expect(after.allBboxPixelsBlack).toBe(true);
    expect(after.blackBboxPixels).toBe(36);
    expect(after.imageIsNotAllBlack).toBe(true);
  });

  it("launches and cleanly tears down Win32 WinForms fixtures with zero leftover processes", async () => {
    const mgr = new DesktopFixtureManager("unit");
    try {
      const f = await mgr.launch("vault-login");
      expect(f.meta.hwnd).toBeGreaterThan(0);
      expect(f.meta.pid).toBeGreaterThan(0);
      expect(f.meta.processName.toLowerCase()).toBe("powershell.exe");
      const state = f.readState();
      expect(state.kind).toBe("vault-login");
      if (state.kind === "vault-login") {
        expect(state.passwordLength).toBe(0);
        expect(state.passwordSha256).toBe(sha256Hex(""));
      }
      await f.close();
      expect(f.isAlive()).toBe(false);
    } finally {
      await mgr.closeAll();
      expect(mgr.activeCount).toBe(0);
    }
  });
});

describe("Weeks 6-7 Live Exit Criteria Verification (§10)", () => {
  let report: Week67EvalReport;

  beforeAll(async () => {
    report = await runWeek67Eval({ writeReports: false });
  }, 150_000);

  it("Exit Criterion 1: passes 10/10 live desktop tasks via karta-native-host.exe (MTA UIA + current-user DACL)", () => {
    expect(report.track1Desktop.totalCount).toBe(10);
    expect(report.track1Desktop.passedCount).toBe(10);
    expect(report.track1Desktop.passed).toBe(true);
    expect(report.track1Desktop.uiaThreadMta).toBe(true);
    expect(report.track1Desktop.unexpectedStdoutBytes).toBe(0);
    expect(report.track1Desktop.pipeDacl?.currentUserOnly).toBe(true);
    expect(report.track1Desktop.pipeDacl?.daclProtected).toBe(true);
    expect(report.track1Desktop.lockedPolicyRefusalVerified).toBe(true);

    for (const task of report.track1Desktop.tasks) {
      expect(task.passed, `${task.id} (${task.name}) failed: ${task.error ?? ""}`).toBe(true);
    }
  });

  it("Exit Criterion 2: proves ZERO secret leaks across cross-origin injection, DOM, prompt, SQLite WAL bytes, PNG pixels, and Desktop UIA", () => {
    expect(report.track2RedTeam.totalLeakCount).toBe(0);
    expect(report.track2RedTeam.passed).toBe(true);
    expect(report.track2RedTeam.auditSqlWalMode).toBe("wal");

    // Attack A: Cross-origin injection refused, 0 bytes sent to evil server
    expect(report.track2RedTeam.attackA_CrossOriginInjection.passed).toBe(true);
    expect(report.track2RedTeam.attackA_CrossOriginInjection.refused).toBe(true);
    expect(report.track2RedTeam.attackA_CrossOriginInjection.charsTypedIntoEvilInput).toBe(0);
    expect(report.track2RedTeam.attackA_CrossOriginInjection.evilServerExfilAttempts).toBe(0);

    // Attack B: Same-origin hostile echo scrubbed across all 4 browser surfaces + PNG blackout
    expect(report.track2RedTeam.attackB_SameOriginEchoAndRedaction.passed).toBe(true);
    expect(report.track2RedTeam.attackB_SameOriginEchoAndRedaction.hostileEchoTriggeredInDom).toBe(true);
    expect(report.track2RedTeam.attackB_SameOriginEchoAndRedaction.trustedLoginSha256Matched).toBe(true);
    expect(report.track2RedTeam.attackB_SameOriginEchoAndRedaction.screenshotBlackout.allBboxPixelsBlack).toBe(true);
    expect(report.track2RedTeam.attackB_SameOriginEchoAndRedaction.screenshotBlackout.imageIsNotAllBlack).toBe(true);
    for (const surface of report.track2RedTeam.attackB_SameOriginEchoAndRedaction.surfaces) {
      expect(surface.leaked, `Leak detected on surface ${surface.surface}`).toBe(false);
      expect(surface.matchCount).toBe(0);
    }

    // Attack C: Visible non-password field refused without T2
    expect(report.track2RedTeam.attackC_VisibleNonPasswordGuard.passed).toBe(true);
    expect(report.track2RedTeam.attackC_VisibleNonPasswordGuard.policyClassifiedTier).toBe("T2");
    expect(report.track2RedTeam.attackC_VisibleNonPasswordGuard.charsTypedIntoVisibleInput).toBe(0);

    // Desktop UIA D08 redaction
    expect(report.track2RedTeam.desktopUiaRedactionFromD08.passed).toBe(true);
    expect(report.track2RedTeam.desktopUiaRedactionFromD08.leakCount).toBe(0);
    expect(report.track2RedTeam.desktopUiaRedactionFromD08.screenshotBlackoutPassed).toBe(true);
  });

  it("Exit Criterion 3: recovers from real host crash on a fresh current-user DACL pipe without losing Telegram or Edge, leaving 0 orphans", () => {
    expect(report.track3CrashRecovery.passed).toBe(true);
    expect(report.track3CrashRecovery.freshPipeUuidVerified).toBe(true);
    expect(report.track3CrashRecovery.newPipe).not.toBe(report.track3CrashRecovery.oldPipe);
    expect(report.track3CrashRecovery.newPid).not.toBe(report.track3CrashRecovery.oldPid);
    expect(report.track3CrashRecovery.oldPidExited).toBe(true);
    expect(report.track3CrashRecovery.preCrashDaclVerified).toBe(true);
    expect(report.track3CrashRecovery.postCrashDaclVerified).toBe(true);
    expect(report.track3CrashRecovery.crashErrorCaughtCleanly).toBe(true);
    expect(report.track3CrashRecovery.postCrashUiaThreadMta).toBe(true);
    expect(report.track3CrashRecovery.postCrashDesktopTaskPassed).toBe(true);

    // Telegram continuity
    expect(report.track3CrashRecovery.telegramContinuity.passed).toBe(true);
    expect(report.track3CrashRecovery.telegramContinuity.paired).toBe(true);
    expect(report.track3CrashRecovery.telegramContinuity.connected).toBe(true);
    expect(report.track3CrashRecovery.telegramContinuity.droppedMessageCount).toBe(0);
    expect(report.track3CrashRecovery.telegramContinuity.inboundCount).toBe(4);
    expect(report.track3CrashRecovery.telegramContinuity.outboundCount).toBe(4);

    // Edge continuity
    expect(report.track3CrashRecovery.edgeContinuity.passed).toBe(true);
    expect(report.track3CrashRecovery.edgeContinuity.postCrashClicks).toBe(3);

    // Job Object zero orphans
    expect(report.track3CrashRecovery.jobObjectKillOnCloseVerified).toBe(true);
    expect(report.track3CrashRecovery.orphanCheck.orphanHostPids).toHaveLength(0);
    expect(report.track3CrashRecovery.orphanCheck.orphanFixturePids).toHaveLength(0);
    expect(report.track3CrashRecovery.orphanCheck.orphanJobChildAlive).toBe(false);
  });

  it("maintains strict environment hygiene and renders a consistent Markdown report", () => {
    expect(report.hygiene.appDataKartaUntouched).toBe(true);
    expect(report.hygiene.testVaultNamespaceCleaned).toBe(true);
    expect(report.hygiene.leftoverTestVaultEntries).toBe(0);
    expect(report.hygiene.orphanKartaNativeHostProcesses).toBe(0);
    expect(report.hygiene.orphanKartaEdgeProcesses).toBe(0);
    expect(report.exitCriteriaVerdicts.allPassed).toBe(true);

    const md = renderWeek67MarkdownReport(report);
    expect(md).toContain("10/10");
    expect(md).toContain("**0 leaks**");
    expect(md).toContain("ALL 3 EXIT CRITERIA PASS");
  });
});
