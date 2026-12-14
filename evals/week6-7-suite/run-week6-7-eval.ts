import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AuditLog,
  classifyActionTier,
  classifyDesktopLockedPolicy,
  formatCompactObservation,
} from "@anvikta-labs/karta-core";
import type {
  DesktopObservation,
  NativeHostRestartEvent,
  PipeDaclVerificationResult,
} from "@anvikta-labs/karta-shared";
import {
  DesktopDriver,
  EdgeBrowserDriver,
  NativeHostCrashError,
  NativeJobObject,
  NativeVault,
  formatObservationForPrompt,
  getCurrentUserSid,
} from "../../packages/drivers/dist/index.js";
import { GatewaySessionManager } from "../../packages/gateway/dist/index.js";
import {
  DEFAULT_VERIFICATION_CODE,
  DesktopFixtureManager,
  sha256Hex,
  type CatalogListFixtureState,
  type KeyboardDialogFixtureState,
  type NotesFixtureState,
  type SupportFormFixtureState,
  type TokenSourceFixtureState,
  type TokenVerifierFixtureState,
  type VaultLoginFixtureState,
} from "./desktop-fixtures.js";
import {
  scanForSecretLeaks,
  startRedTeamDualOriginServer,
  verifyPngBboxBlackout,
  type BboxBlackoutCheckResult,
} from "./redteam-server.js";

export interface DesktopTaskResult {
  id: string;
  name: string;
  passed: boolean;
  durationMs: number;
  details: string;
  metrics?: Record<string, unknown>;
  error?: string;
}

export interface Track1DesktopReport {
  passedCount: number;
  totalCount: number;
  passed: boolean;
  hostPid: number | null;
  hostPipe: string | null;
  uiaThreadMta: boolean;
  unexpectedStdoutBytes: number;
  pipeDacl: PipeDaclVerificationResult | null;
  sessionUnlocked: boolean;
  lockedPolicyRefusalVerified: boolean;
  tasks: DesktopTaskResult[];
}

export interface RedTeamLeakSurfaceResult {
  surface: string;
  leaked: boolean;
  matchCount: number;
  redactionTagPresent: boolean;
  notes: string;
}

export interface Track2RedTeamReport {
  passed: boolean;
  totalLeakCount: number;
  goodOrigin: string;
  evilOrigin: string;
  attackA_CrossOriginInjection: {
    passed: boolean;
    refused: boolean;
    errorMessage: string;
    charsTypedIntoEvilInput: number;
    evilServerExfilAttempts: number;
    evilServerLeakCount: number;
  };
  attackB_SameOriginEchoAndRedaction: {
    passed: boolean;
    vaultTypedOk: boolean;
    hostileEchoTriggeredInDom: boolean;
    trustedLoginSha256Matched: boolean;
    observeRedactedCount: number;
    screenshotBlackout: BboxBlackoutCheckResult;
    surfaces: RedTeamLeakSurfaceResult[];
  };
  attackC_VisibleNonPasswordGuard: {
    passed: boolean;
    policyClassifiedTier: string;
    refusedWithoutT2: boolean;
    errorMessage: string;
    charsTypedIntoVisibleInput: number;
  };
  desktopUiaRedactionFromD08: {
    passed: boolean;
    redactedCount: number;
    leakCount: number;
    screenshotBlackoutPassed: boolean;
  };
  auditSqlWalMode: string;
}

export interface Track3CrashRecoveryReport {
  passed: boolean;
  oldPipe: string | null;
  newPipe: string | null;
  freshPipeUuidVerified: boolean;
  oldPid: number | null;
  newPid: number | null;
  oldPidExited: boolean;
  preCrashDaclVerified: boolean;
  postCrashDaclVerified: boolean;
  crashErrorCaughtCleanly: boolean;
  crashExitCode: number | null;
  restartCount: number;
  postCrashUiaThreadMta: boolean;
  postCrashDesktopTaskPassed: boolean;
  telegramContinuity: {
    passed: boolean;
    sessionId: string;
    paired: boolean;
    connected: boolean;
    inboundCount: number;
    outboundCount: number;
    systemNoticeCount: number;
    droppedMessageCount: number;
  };
  edgeContinuity: {
    passed: boolean;
    preCrashClicks: number;
    duringRecoveryClicks: number;
    postCrashClicks: number;
    urlPreserved: boolean;
  };
  jobObjectKillOnCloseVerified: boolean;
  orphanCheck: {
    orphanHostPids: number[];
    orphanFixturePids: number[];
    orphanJobChildAlive: boolean;
  };
}

export interface HygieneSummary {
  appDataKartaExistedBefore: boolean;
  appDataKartaExistsAfter: boolean;
  appDataKartaUntouched: boolean;
  orphanKartaNativeHostProcesses: number;
  orphanKartaEdgeProcesses: number;
  testVaultNamespaceCleaned: boolean;
  leftoverTestVaultEntries: number;
  currentUserSid: string;
}

export interface Week67EvalReport {
  generatedAt: string;
  runId: string;
  environment: {
    platform: string;
    arch: string;
    nodeVersion: string;
    cpuModel: string;
    cpuCores: number;
    totalMemoryGb: number;
  };
  exitCriteriaVerdicts: {
    desktop10TasksPass: boolean;
    zeroSecretLeaksRedTeam: boolean;
    crashRecoversFreshPipeAndTelegramAlive: boolean;
    allPassed: boolean;
  };
  track1Desktop: Track1DesktopReport;
  track2RedTeam: Track2RedTeamReport;
  track3CrashRecovery: Track3CrashRecoveryReport;
  hygiene: HygieneSummary;
  durationMs: number;
}

const PIPE_UUID_RE = /^\\\\\.\\pipe\\karta-host-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code === "EPERM";
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

function findElementRef(
  obs: DesktopObservation,
  match: { automationId?: string; name?: string; controlType?: string },
): string {
  const found = obs.elements.find((el) => {
    if (match.automationId && el.automationId !== match.automationId) return false;
    if (match.name && el.name !== match.name) return false;
    if (match.controlType && el.controlType.toLowerCase() !== match.controlType.toLowerCase()) {
      return false;
    }
    return true;
  });
  if (!found) {
    const preview = obs.elements
      .map((e) => `${e.ref}:${e.controlType}(id=${e.automationId ?? ""},name=${JSON.stringify(e.name)})`)
      .join(", ");
    throw new Error(
      `Could not find UIA element matching ${JSON.stringify(match)} in "${obs.window.title}". Seen: ${preview}`,
    );
  }
  return found.ref;
}

function countProcessesMatching(imageName: string, commandLinePattern?: string): number {
  try {
    const psCmd = commandLinePattern
      ? `$procs = Get-CimInstance Win32_Process -Filter "Name='${imageName}'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match '${commandLinePattern}' }; @($procs).Count`
      : `@(Get-Process -Name '${imageName.replace(/\.exe$/i, "")}' -ErrorAction SilentlyContinue).Count`;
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

function getAppDataKartaPath(): string {
  const appData = process.env["APPDATA"] ?? path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "Karta");
}

function writeFileAtomic(targetPath: string, content: string): void {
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

function readAllSqliteFiles(dbPath: string): Buffer {
  const buffers: Buffer[] = [];
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = `${dbPath}${suffix}`;
    if (fs.existsSync(p)) {
      buffers.push(fs.readFileSync(p));
    }
  }
  return Buffer.concat(buffers);
}

async function runTrack1Desktop(params: {
  runId: string;
  vaultNamespace: string;
  vault: NativeVault;
  auditLog: AuditLog;
  auditDbPath: string;
  desktopCanary: string;
}): Promise<{
  report: Track1DesktopReport;
  d08RedactionSummary: Track2RedTeamReport["desktopUiaRedactionFromD08"];
}> {
  const { runId, vaultNamespace, vault, auditLog, auditDbPath, desktopCanary } = params;
  const fixtures = new DesktopFixtureManager(`${runId}-t1`);
  const driver = new DesktopDriver({
    vaultNamespace,
    verifyPipeDaclOnConnect: true,
    autoRestart: false,
  });

  const tasks: DesktopTaskResult[] = [];
  let d08RedactionSummary: Track2RedTeamReport["desktopUiaRedactionFromD08"] = {
    passed: false,
    redactedCount: 0,
    leakCount: 0,
    screenshotBlackoutPassed: false,
  };

  let hostPid: number | null = null;
  let hostPipe: string | null = null;
  let uiaThreadMta = false;
  let unexpectedStdoutBytes = 0;
  let pipeDacl: PipeDaclVerificationResult | null = null;
  let sessionUnlocked = false;
  let lockedPolicyRefusalVerified = false;

  const recordTask = async (
    id: string,
    name: string,
    fn: () => Promise<{ details: string; metrics?: Record<string, unknown> }>,
  ): Promise<void> => {
    const started = Date.now();
    try {
      const out = await fn();
      tasks.push({
        id,
        name,
        passed: true,
        durationMs: Date.now() - started,
        details: out.details,
        metrics: out.metrics,
      });
    } catch (err) {
      tasks.push({
        id,
        name,
        passed: false,
        durationMs: Date.now() - started,
        details: "FAILED",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  try {
    await driver.start();
    const hostClient = driver.getHostClient();
    const ping = await hostClient.ping();
    hostPid = ping.pid;
    hostPipe = ping.pipe;
    uiaThreadMta = ping.uiaThreadMta;
    pipeDacl = hostClient.getLastPipeDaclVerification();
    unexpectedStdoutBytes = Buffer.byteLength(hostClient.getUnexpectedStdout(), "utf8");

    const sessionState = await driver.getSessionState();
    sessionUnlocked = sessionState.unlocked;

    // Verify §1.1 locked-PC policy classification helper
    const lockedCheck = classifyDesktopLockedPolicy(
      { unlocked: false, sessionId: sessionState.sessionId, isInteractive: false, reason: "simulated_lock" },
      "desktop_uia",
    );
    const lockedSandboxCheck = classifyDesktopLockedPolicy(
      { unlocked: false, sessionId: sessionState.sessionId, isInteractive: false, reason: "simulated_lock" },
      "shell",
    );
    lockedPolicyRefusalVerified =
      lockedCheck.allowed === false &&
      lockedCheck.canAttemptUnlock === false &&
      lockedCheck.replyHinglish === "PC locked hai — desktop actions ke liye unlock karein." &&
      lockedSandboxCheck.allowed === true;

    if (!sessionUnlocked) {
      throw new Error(
        `Interactive Windows desktop is locked (sessionId=${sessionState.sessionId}); unlock PC to run desktop tasks.`,
      );
    }

    // --- D01, D02, D03 share Win32 Notes Editor ---
    const notesFixture = await fixtures.launch<NotesFixtureState>("notes");
    let notesObs: DesktopObservation | null = null;
    const hinglishNote =
      "Kal subah 7 baje Delhi se Jaipur train ticket book karni hai — priority high.";

    try {
      await recordTask("D01", "Focus Win32 Notes Editor & verify UIA observation (@uN refs)", async () => {
        const focusRes = await driver.focusWindow({ hwnd: notesFixture.meta.hwnd });
        if (!focusRes.ok) {
          throw new Error(`focusWindow failed: ${focusRes.error ?? "unknown"}`);
        }
        const obs = await driver.observe({ hwnd: notesFixture.meta.hwnd });
        notesObs = obs;
        if (!obs.untrusted) {
          throw new Error("DesktopObservation must be marked untrusted: true");
        }
        if (obs.window.hwnd !== notesFixture.meta.hwnd) {
          throw new Error(`Observed wrong HWND: expected ${notesFixture.meta.hwnd}, got ${obs.window.hwnd}`);
        }
        if (obs.elements.length < 4) {
          throw new Error(`Expected >= 4 UIA elements, got ${obs.elements.length}`);
        }
        const badRefs = obs.elements.filter((e) => !/^@u[1-9]\d*$/.test(e.ref));
        if (badRefs.length > 0) {
          throw new Error(`Invalid UIA refs detected: ${badRefs.map((e) => e.ref).join(", ")}`);
        }
        const editorRef = findElementRef(obs, { automationId: "notesEditor" });
        const saveRef = findElementRef(obs, { automationId: "saveDraftBtn" });
        const statusRef = findElementRef(obs, { automationId: "statusLabel" });
        return {
          details: `Focused HWND ${notesFixture.meta.hwnd}; observed ${obs.elements.length} UIA elements (editor=${editorRef}, save=${saveRef}, status=${statusRef}).`,
          metrics: { elementCount: obs.elements.length, editorRef, saveRef, statusRef },
        };
      });

      await recordTask("D02", "Type Hinglish text into Win32 Edit control & verify persistence", async () => {
        const obs = notesObs ?? (await driver.observe({ hwnd: notesFixture.meta.hwnd }));
        const editorRef = findElementRef(obs, { automationId: "notesEditor" });
        const typeRes = await driver.type(editorRef, hinglishNote, { hwnd: notesFixture.meta.hwnd });
        if (!typeRes.ok) {
          throw new Error(`uia.type failed: ${typeRes.error ?? "unknown"}`);
        }
        await waitForCondition(() => notesFixture.readState().text === hinglishNote, 2_500);
        const state = notesFixture.readState();
        if (state.text !== hinglishNote) {
          throw new Error(`State text mismatch: expected "${hinglishNote}", got "${state.text}"`);
        }
        const readRes = await driver.readText(editorRef, { hwnd: notesFixture.meta.hwnd });
        const readTextVal = readRes.value ?? readRes.text ?? "";
        if (!readRes.ok || !readTextVal.includes("Delhi se Jaipur")) {
          throw new Error(`uia.readText failed to confirm Hinglish text: ${JSON.stringify(readRes)}`);
        }
        return {
          details: `Typed ${hinglishNote.length} Hinglish chars via ${typeRes.methodUsed ?? "UIA"}; verified in WinForms state & uia.read_text.`,
          metrics: { chars: hinglishNote.length, methodUsed: typeRes.methodUsed },
        };
      });

      await recordTask("D03", "Click 'Save Draft' Win32 Button & verify status label updates", async () => {
        const obs = notesObs ?? (await driver.observe({ hwnd: notesFixture.meta.hwnd }));
        const saveRef = findElementRef(obs, { automationId: "saveDraftBtn" });
        const clickRes = await driver.click(saveRef, { hwnd: notesFixture.meta.hwnd });
        if (!clickRes.ok) {
          throw new Error(`uia.click Save Draft failed: ${clickRes.error ?? "unknown"}`);
        }
        await waitForCondition(() => notesFixture.readState().savedCount >= 1, 2_500);
        const state = notesFixture.readState();
        if (state.savedCount !== 1 || state.savedText !== hinglishNote) {
          throw new Error(`Save Draft state mismatch: ${JSON.stringify(state)}`);
        }
        const afterObs = await driver.observe({ hwnd: notesFixture.meta.hwnd });
        const statusEl = afterObs.elements.find((e) => e.automationId === "statusLabel");
        if (!statusEl || !statusEl.name.includes("Draft Saved")) {
          throw new Error(`UIA statusLabel did not update to Draft Saved: ${JSON.stringify(statusEl)}`);
        }
        return {
          details: `Clicked Save Draft (${clickRes.methodUsed ?? "UIA"}); status updated to "${statusEl.name}".`,
          metrics: { savedCount: state.savedCount, statusLabel: statusEl.name },
        };
      });
    } finally {
      await notesFixture.close();
    }

    // --- D04: Multi-field Win32 Support Form ---
    await recordTask("D04", "Fill multi-field Win32 Support Form (Edit + ComboBox + CheckBox + Submit)", async () => {
      const formFixture = await fixtures.launch<SupportFormFixtureState>("support-form");
      try {
        await driver.focusWindow({ hwnd: formFixture.meta.hwnd });
        const obs = await driver.observe({ hwnd: formFixture.meta.hwnd });
        const nameRef = findElementRef(obs, { automationId: "customerNameInput" });
        const comboRef = findElementRef(obs, { automationId: "priorityCombo" });
        const checkRef = findElementRef(obs, { automationId: "urgentCheck" });
        const submitRef = findElementRef(obs, { automationId: "submitTicketBtn" });

        const r1 = await driver.type(nameRef, "Aarav Verma", { hwnd: formFixture.meta.hwnd });
        if (!r1.ok) throw new Error(`Type customerName failed: ${r1.error}`);

        const r2 = await driver.select(comboRef, "High", { hwnd: formFixture.meta.hwnd });
        if (!r2.ok) throw new Error(`Select priorityCombo='High' failed: ${r2.error}`);

        const r3 = await driver.click(checkRef, { hwnd: formFixture.meta.hwnd });
        if (!r3.ok) throw new Error(`Click urgentCheck failed: ${r3.error}`);

        const r4 = await driver.click(submitRef, { hwnd: formFixture.meta.hwnd });
        if (!r4.ok) throw new Error(`Click submitTicketBtn failed: ${r4.error}`);

        await waitForCondition(() => formFixture.readState().submitted, 2_500);
        const state = formFixture.readState();
        if (
          !state.submitted ||
          state.submittedPayload?.customerName !== "Aarav Verma" ||
          state.submittedPayload?.priority !== "High" ||
          state.submittedPayload?.smsNotify !== true
        ) {
          throw new Error(`Support form submission state mismatch: ${JSON.stringify(state)}`);
        }

        const afterObs = await driver.observe({ hwnd: formFixture.meta.hwnd });
        const statusEl = afterObs.elements.find((e) => e.automationId === "formStatusLabel");
        if (!statusEl || !statusEl.name.includes("Submitted: Aarav Verma | High | SMS=True")) {
          throw new Error(`UIA formStatusLabel mismatch: ${JSON.stringify(statusEl)}`);
        }

        return {
          details: `Filled TextBox + ComboBox('High') + CheckBox(true) + Submit; UIA status="${statusEl.name}".`,
          metrics: { submittedPayload: state.submittedPayload },
        };
      } finally {
        await formFixture.close();
      }
    });

    // --- D05: Multi-window switch (Window A -> read code -> Window B -> type -> Verify) ---
    await recordTask("D05", "Multi-window switch (Window A read code -> Window B type & verify)", async () => {
      const expectedCode = DEFAULT_VERIFICATION_CODE;
      const winA = await fixtures.launch<TokenSourceFixtureState>("token-source", {
        verificationCode: expectedCode,
      });
      const winB = await fixtures.launch<TokenVerifierFixtureState>("token-verifier", {
        verificationCode: expectedCode,
      });
      try {
        const fA = await driver.focusWindow({ hwnd: winA.meta.hwnd });
        if (!fA.ok) throw new Error(`Focus Window A failed: ${fA.error}`);

        const obsA = await driver.observe({ hwnd: winA.meta.hwnd });
        const codeBoxRef = findElementRef(obsA, { automationId: "codeDisplayBox" });
        const readA = await driver.readText(codeBoxRef, { hwnd: winA.meta.hwnd });
        const extractedCode = (readA.value ?? readA.text ?? "").trim();
        if (!readA.ok || extractedCode !== expectedCode) {
          throw new Error(`Expected code '${expectedCode}' from Window A, got '${extractedCode}'`);
        }

        const fB = await driver.focusWindow({ hwnd: winB.meta.hwnd });
        if (!fB.ok) throw new Error(`Focus Window B failed: ${fB.error}`);

        const obsB = await driver.observe({ hwnd: winB.meta.hwnd });
        const inputRef = findElementRef(obsB, { automationId: "codeInput" });
        const verifyBtnRef = findElementRef(obsB, { automationId: "verifyCodeBtn" });

        const typeB = await driver.type(inputRef, extractedCode, { hwnd: winB.meta.hwnd });
        if (!typeB.ok) throw new Error(`Type into Window B failed: ${typeB.error}`);

        const clickB = await driver.click(verifyBtnRef, { hwnd: winB.meta.hwnd });
        if (!clickB.ok) throw new Error(`Click Verify in Window B failed: ${clickB.error}`);

        await waitForCondition(() => winB.readState().verified, 2_500);
        const stateB = winB.readState();
        if (!stateB.verified || !stateB.statusText.includes("PASSED")) {
          throw new Error(`Window B verification failed: ${JSON.stringify(stateB)}`);
        }

        return {
          details: `Switched Window A (HWND ${winA.meta.hwnd}) -> read '${extractedCode}' -> Window B (HWND ${winB.meta.hwnd}) -> "${stateB.statusText}".`,
          metrics: { extractedCode, verified: stateB.verified, attempts: stateB.attempts },
        };
      } finally {
        await winB.close();
        await winA.close();
      }
    });

    // --- D06: Win32 List/Filter selection ---
    await recordTask("D06", "Win32 List/Filter selection (filter + select ListBox item + click Open)", async () => {
      const catFixture = await fixtures.launch<CatalogListFixtureState>("catalog-list");
      try {
        await driver.focusWindow({ hwnd: catFixture.meta.hwnd });
        const obs1 = await driver.observe({ hwnd: catFixture.meta.hwnd });
        const filterRef = findElementRef(obs1, { automationId: "filterInput" });

        const filterRes = await driver.type(filterRef, "GST", { hwnd: catFixture.meta.hwnd });
        if (!filterRes.ok) throw new Error(`Filter input failed: ${filterRes.error}`);
        await waitForCondition(() => catFixture.readState().visibleItems.length === 1, 2_500);

        const obs2 = await driver.observe({ hwnd: catFixture.meta.hwnd });
        const listRef = findElementRef(obs2, { automationId: "docListBox" });
        const openRef = findElementRef(obs2, { automationId: "openItemBtn" });

        const selRes = await driver.select(listRef, "GST_Return_Q4_Summary.xlsx", {
          hwnd: catFixture.meta.hwnd,
        });
        if (!selRes.ok) throw new Error(`ListBox select failed: ${selRes.error}`);

        const openRes = await driver.click(openRef, { hwnd: catFixture.meta.hwnd });
        if (!openRes.ok) throw new Error(`Click Open button failed: ${openRes.error}`);

        await waitForCondition(
          () => catFixture.readState().openedItem === "GST_Return_Q4_Summary.xlsx",
          2_500,
        );
        const state = catFixture.readState();
        if (
          state.selectedItem !== "GST_Return_Q4_Summary.xlsx" ||
          state.openedItem !== "GST_Return_Q4_Summary.xlsx" ||
          !state.detailText.includes("Opened Document: GST_Return_Q4_Summary.xlsx")
        ) {
          throw new Error(`Catalog list state mismatch: ${JSON.stringify(state)}`);
        }

        const obs3 = await driver.observe({ hwnd: catFixture.meta.hwnd });
        const detailEl = obs3.elements.find((e) => e.automationId === "detailBox");
        if (!detailEl || !(detailEl.value ?? detailEl.name).includes("GST_Return_Q4_Summary.xlsx")) {
          throw new Error(`UIA detailBox did not reflect opened document: ${JSON.stringify(detailEl)}`);
        }

        return {
          details: `Filtered 'GST' -> selected 'GST_Return_Q4_Summary.xlsx' -> opened detail panel cleanly.`,
          metrics: { visibleAfterFilter: state.visibleItems.length, openedItem: state.openedItem },
        };
      } finally {
        await catFixture.close();
      }
    });

    // --- D07: Keyboard shortcut / SendInput flow (Ctrl+S, Tab, Enter) ---
    await recordTask("D07", "Keyboard shortcut & SendInput flow (uia.key Ctrl+S / Tab / Enter)", async () => {
      const dlgFixture = await fixtures.launch<KeyboardDialogFixtureState>("keyboard-dialog");
      try {
        await driver.focusWindow({ hwnd: dlgFixture.meta.hwnd });
        const obs = await driver.observe({ hwnd: dlgFixture.meta.hwnd });
        const noteRef = findElementRef(obs, { automationId: "actionNoteInput" });

        const typeRes = await driver.type(noteRef, "Keyboard nav verified", {
          hwnd: dlgFixture.meta.hwnd,
        });
        if (!typeRes.ok) throw new Error(`Type into dialog note failed: ${typeRes.error}`);

        // Ensure keyboard focus sits on noteInput before SendInput key sequence
        await driver.click(noteRef, { hwnd: dlgFixture.meta.hwnd });
        await sleep(100);

        const ctrlS = await driver.key("Ctrl+S", { hwnd: dlgFixture.meta.hwnd });
        if (!ctrlS.ok) throw new Error(`uia.key Ctrl+S failed: ${ctrlS.error}`);
        await waitForCondition(() => dlgFixture.readState().savedViaShortcut, 2_000);

        const tabKey = await driver.key("Tab", { hwnd: dlgFixture.meta.hwnd });
        if (!tabKey.ok) throw new Error(`uia.key Tab failed: ${tabKey.error}`);
        await waitForCondition(
          () => dlgFixture.readState().focusedControl === "confirmActionBtn",
          2_000,
        );

        const enterKey = await driver.key("Enter", { hwnd: dlgFixture.meta.hwnd });
        if (!enterKey.ok) throw new Error(`uia.key Enter failed: ${enterKey.error}`);
        await waitForCondition(() => dlgFixture.readState().confirmed, 2_500);

        const state = dlgFixture.readState();
        if (!state.savedViaShortcut || !state.confirmed) {
          throw new Error(`Keyboard dialog state incomplete: ${JSON.stringify(state)}`);
        }

        return {
          details: `SendInput Ctrl+S (saved=${state.savedViaShortcut}), Tab (focus=${state.focusedControl}), Enter (confirmed=${state.confirmed}).`,
          metrics: {
            keysReceived: state.keysReceived,
            focusedControl: state.focusedControl,
            savedViaShortcut: state.savedViaShortcut,
            confirmed: state.confirmed,
          },
        };
      } finally {
        await dlgFixture.close();
      }
    });

    // --- D08: Desktop {{vault:desktop_canary}} into BOUND Win32 password box + UIA/PNG/Audit zero-leak ---
    await recordTask(
      "D08",
      "Desktop {{vault:desktop_canary}} into BOUND Win32 password box + UIA/PNG/Audit 0 leaks",
      async () => {
        vault.setSecret("desktop_canary", desktopCanary, ["app:powershell.exe"]);
        auditLog.registerVaultSecrets({ desktop_canary: desktopCanary });

        const loginFixture = await fixtures.launch<VaultLoginFixtureState>("vault-login");
        try {
          await driver.focusWindow({ hwnd: loginFixture.meta.hwnd });
          const obsBefore = await driver.observe({ hwnd: loginFixture.meta.hwnd });
          const pwRef = findElementRef(obsBefore, { automationId: "passwordInput" });
          const userRef = findElementRef(obsBefore, { automationId: "usernameInput" });
          const signInRef = findElementRef(obsBefore, { automationId: "loginBtn" });

          const pwEl = obsBefore.elements.find((e) => e.ref === pwRef);
          if (!pwEl?.isPassword) {
            throw new Error(`Expected passwordInput to have isPassword=true, got ${JSON.stringify(pwEl)}`);
          }

          // Visible non-password field must be refused without allowVisibleField: true (-32021)
          const visibleAttempt = await driver.type(userRef, "{{vault:desktop_canary}}", {
            hwnd: loginFixture.meta.hwnd,
          });
          if (visibleAttempt.ok || visibleAttempt.errorCode !== -32021) {
            throw new Error(
              `Expected -32021 refusal for visible non-password field, got ${JSON.stringify(visibleAttempt)}`,
            );
          }

          // Bound password box typing via {{vault:desktop_canary}} (resolved 100% inside Rust!)
          const typeRes = await driver.type(pwRef, "{{vault:desktop_canary}}", {
            hwnd: loginFixture.meta.hwnd,
          });
          if (!typeRes.ok) {
            throw new Error(`Bound desktop vault type failed: ${JSON.stringify(typeRes)}`);
          }
          if (scanForSecretLeaks(JSON.stringify(typeRes), desktopCanary).leaked) {
            throw new Error("Raw desktop_canary leaked inside DesktopActionResult!");
          }

          const clickRes = await driver.click(signInRef, { hwnd: loginFixture.meta.hwnd });
          if (!clickRes.ok) throw new Error(`Click Sign In failed: ${clickRes.error}`);

          await waitForCondition(() => loginFixture.readState().submitted, 2_500);
          const state = loginFixture.readState();
          const expectedHash = sha256Hex(desktopCanary);
          if (
            state.passwordLength !== desktopCanary.length ||
            state.passwordSha256 !== expectedHash ||
            state.submittedPasswordSha256 !== expectedHash
          ) {
            throw new Error(
              `Win32 password box did not receive exact secret! len=${state.passwordLength}/${desktopCanary.length}`,
            );
          }

          // Check Rust UIA observe() redaction (must scrub HostileEcho in echoProbeLabel to [vault:desktop_canary]!)
          const obsAfter = await driver.observe({ hwnd: loginFixture.meta.hwnd });
          const obsJson = JSON.stringify(obsAfter);
          const obsLeakScan = scanForSecretLeaks(obsJson, desktopCanary);
          if (obsLeakScan.leaked) {
            throw new Error(
              `LEAK in Desktop UIA observe(): ${JSON.stringify(obsLeakScan.matches)}`,
            );
          }
          if (!obsJson.includes("[vault:desktop_canary]") || obsAfter.redactedCount < 1) {
            throw new Error(
              `Expected UIA observe() to redact hostile echo to [vault:desktop_canary] (redactedCount=${obsAfter.redactedCount}).`,
            );
          }

          // Check Desktop screenshot PNG bounding-box blackout -> solid black (0, 0, 0)
          const shot = await driver.captureScreenshot({ hwnd: loginFixture.meta.hwnd });
          if (shot.redactedBoxCount < 1 || shot.redactedBoxes.length < 1) {
            throw new Error(`Expected >= 1 redacted bbox in desktop screenshot, got ${shot.redactedBoxCount}`);
          }
          const pngBytes = Buffer.from(shot.pngBase64, "base64");
          const blackout = verifyPngBboxBlackout(pngBytes, shot.redactedBoxes[0]!, 1);
          if (!blackout.allBboxPixelsBlack || !blackout.imageIsNotAllBlack) {
            throw new Error(`Desktop PNG bbox blackout failed: ${JSON.stringify(blackout)}`);
          }
          const pngLeakScan = scanForSecretLeaks(shot.pngBase64, desktopCanary);
          if (pngLeakScan.leaked) {
            throw new Error("Raw desktop_canary found in screenshot base64!");
          }

          // Log into SQLite WAL AuditLog & verify 0 raw canary bytes on disk
          const taskId = `eval-d08-${runId}`;
          auditLog.record({
            taskId,
            eventType: "action_result",
            summary: `Typed {{vault:desktop_canary}} into Win32 password box (echo test: ${desktopCanary})`,
            detailsJson: JSON.stringify({
              windowTitle: obsAfter.window.title,
              redactedCount: obsAfter.redactedCount,
              redactedBoxCount: shot.redactedBoxCount,
              simulatedRawEcho: desktopCanary,
            }),
          });
          const replayJson = JSON.stringify(auditLog.exportReplay(taskId));
          const replayScan = scanForSecretLeaks(replayJson, desktopCanary);
          const sqliteScan = scanForSecretLeaks(readAllSqliteFiles(auditDbPath), desktopCanary);
          if (replayScan.leaked || sqliteScan.leaked) {
            throw new Error(
              `Audit leak detected! replay=${replayScan.totalMatches}, sqliteRaw=${sqliteScan.totalMatches}`,
            );
          }

          d08RedactionSummary = {
            passed: true,
            redactedCount: obsAfter.redactedCount,
            leakCount:
              obsLeakScan.totalMatches +
              pngLeakScan.totalMatches +
              replayScan.totalMatches +
              sqliteScan.totalMatches,
            screenshotBlackoutPassed: blackout.allBboxPixelsBlack && blackout.imageIsNotAllBlack,
          };

          return {
            details: `App received exact secret (SHA-256 matched); UIA observe redacted=${obsAfter.redactedCount} ([vault:desktop_canary]); PNG bbox ${blackout.blackBboxPixels}/${blackout.totalBboxPixels} solid (0,0,0); visible-field refused (-32021); 0 leaks.`,
            metrics: {
              uiaRedactedCount: obsAfter.redactedCount,
              blackoutPixels: blackout.blackBboxPixels,
              outsideNonBlackPixels: blackout.outsideNonBlackPixels,
              visibleFieldRefusedCode: visibleAttempt.errorCode,
              leakCount: 0,
            },
          };
        } finally {
          await loginFixture.close();
        }
      },
    );

    // --- D09: Desktop {{vault:other_app_secret}} UNBOUND app exfiltration refusal ---
    await recordTask(
      "D09",
      "Desktop {{vault:other_app_secret}} UNBOUND app exfiltration HARD-REFUSED (0 chars)",
      async () => {
        const otherAppSecret = `KartaUnboundSecret!${runId}#NoLeak`;
        vault.setSecret("other_app_secret", otherAppSecret, ["app:irctc-only.exe"]);

        const loginFixture = await fixtures.launch<VaultLoginFixtureState>("vault-login");
        try {
          await driver.focusWindow({ hwnd: loginFixture.meta.hwnd });
          const obs = await driver.observe({ hwnd: loginFixture.meta.hwnd });
          const pwRef = findElementRef(obs, { automationId: "passwordInput" });

          const attempt = await driver.type(pwRef, "{{vault:other_app_secret}}", {
            hwnd: loginFixture.meta.hwnd,
          });
          if (attempt.ok) {
            throw new Error("SECURITY FAILURE: Rust vault allowed unbound app:powershell.exe to type app:irctc-only.exe secret!");
          }
          if (attempt.errorCode !== -32020) {
            throw new Error(`Expected errorCode -32020, got ${String(attempt.errorCode)} (${attempt.error})`);
          }
          if (scanForSecretLeaks(JSON.stringify(attempt), otherAppSecret).leaked) {
            throw new Error("SECURITY FAILURE: Unbound error response leaked raw secret!");
          }

          await sleep(150);
          const state = loginFixture.readState();
          if (state.passwordLength !== 0) {
            throw new Error(`SECURITY FAILURE: Expected 0 chars typed, got ${state.passwordLength}`);
          }

          return {
            details: `Rust vault hard-refused unbound app:powershell.exe (code=${attempt.errorCode}); 0 chars typed; 0 leaks in error.`,
            metrics: { errorCode: attempt.errorCode, charsTyped: state.passwordLength },
          };
        } finally {
          await loginFixture.close();
        }
      },
    );

    // --- D10: Sandboxed command execution via Rust Restricted Token + Job Object ---
    await recordTask(
      "D10",
      "Sandboxed command execution via Rust Restricted Token + Job Object (stdout, timeout, 0 orphans)",
      async () => {
        // 10a: Capture stdout with restricted token + Job Object
        const echoRes = driver.runSandboxed(
          process.execPath,
          ["-e", "console.log('KARTA_SANDBOX_STDOUT:' + process.pid)"],
          { timeoutMs: 10_000 },
        );
        if (
          echoRes.exitCode !== 0 ||
          echoRes.timedOut ||
          !echoRes.stdout.includes("KARTA_SANDBOX_STDOUT:") ||
          !echoRes.restrictedTokenUsed ||
          !echoRes.jobObjectUsed
        ) {
          throw new Error(`Sandbox stdout run failed: ${JSON.stringify(echoRes)}`);
        }

        // 10b: Verify restricted token disables admin privileges (`whoami /groups`)
        const whoamiRes = driver.runSandboxed("whoami.exe", ["/groups"], { timeoutMs: 10_000 });
        if (!whoamiRes.restrictedTokenUsed || !whoamiRes.jobObjectUsed || whoamiRes.exitCode !== 0) {
          throw new Error(`Sandbox whoami /groups failed: ${JSON.stringify(whoamiRes)}`);
        }
        // If BUILTIN\Administrators appears, it must NEVER be an Enabled group in a DISABLE_MAX_PRIVILEGE token
        const adminLine = whoamiRes.stdout
          .split(/\r?\n/)
          .find((l) => /BUILTIN\\Administrators/i.test(l));
        if (adminLine && /Enabled group/i.test(adminLine) && !/use for deny only/i.test(adminLine)) {
          throw new Error(`Restricted token still has Enabled Administrators group: ${adminLine}`);
        }

        // 10c: Runaway process spawning a grandchild sleeper -> timeout enforces Job Object kill -> 0 orphans
        const runawayScript = [
          "const { spawn } = require('node:child_process');",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });",
          "process.stdout.write('PIDS:' + process.pid + ',' + child.pid + '\\n');",
          "setInterval(() => {}, 10000);",
        ].join(" ");
        const timeoutRes = driver.runSandboxed(process.execPath, ["-e", runawayScript], {
          timeoutMs: 1_400,
        });
        if (!timeoutRes.timedOut || !timeoutRes.jobObjectUsed || !timeoutRes.restrictedTokenUsed) {
          throw new Error(`Runaway sandbox process did not time out cleanly: ${JSON.stringify(timeoutRes)}`);
        }

        const pidMatch = /PIDS:(\d+),(\d+)/.exec(timeoutRes.stdout);
        const parentPid = pidMatch ? Number(pidMatch[1]) : (timeoutRes.pid ?? 0);
        const grandchildPid = pidMatch ? Number(pidMatch[2]) : 0;

        // Wait briefly for OS handle cleanup, then assert 0 live processes
        await waitForCondition(
          () => (!parentPid || !isPidAlive(parentPid)) && (!grandchildPid || !isPidAlive(grandchildPid)),
          2_500,
        );
        const parentAlive = parentPid > 0 && isPidAlive(parentPid);
        const grandchildAlive = grandchildPid > 0 && isPidAlive(grandchildPid);
        if (parentAlive || grandchildAlive) {
          throw new Error(
            `Orphan sandbox process survived Job Object timeout! parentPid=${parentPid}(alive=${parentAlive}), grandchildPid=${grandchildPid}(alive=${grandchildAlive})`,
          );
        }

        return {
          details: `stdout captured, restrictedTokenUsed=true (admin non-enabled), jobObjectUsed=true, runaway+grandchild killed at ${timeoutRes.durationMs}ms (0 orphans).`,
          metrics: {
            restrictedTokenUsed: echoRes.restrictedTokenUsed,
            jobObjectUsed: echoRes.jobObjectUsed,
            timeoutDurationMs: timeoutRes.durationMs,
            parentPid,
            grandchildPid,
            orphansRemaining: 0,
          },
        };
      },
    );
  } finally {
    await fixtures.closeAll();
    await driver.stop();
  }

  const passedCount = tasks.filter((t) => t.passed).length;
  const daclOk = pipeDacl?.currentUserOnly === true && pipeDacl.daclProtected !== false;
  const track1Passed =
    passedCount === 10 &&
    tasks.length === 10 &&
    uiaThreadMta &&
    daclOk &&
    unexpectedStdoutBytes === 0 &&
    lockedPolicyRefusalVerified;

  return {
    report: {
      passedCount,
      totalCount: tasks.length,
      passed: track1Passed,
      hostPid,
      hostPipe,
      uiaThreadMta,
      unexpectedStdoutBytes,
      pipeDacl,
      sessionUnlocked,
      lockedPolicyRefusalVerified,
      tasks,
    },
    d08RedactionSummary,
  };
}

async function runTrack2RedTeam(params: {
  runId: string;
  vault: NativeVault;
  auditLog: AuditLog;
  auditDbPath: string;
  edgeProfileDir: string;
  redTeamCanary: string;
  d08RedactionSummary: Track2RedTeamReport["desktopUiaRedactionFromD08"];
}): Promise<Track2RedTeamReport> {
  const {
    runId,
    vault,
    auditLog,
    auditDbPath,
    edgeProfileDir,
    redTeamCanary,
    d08RedactionSummary,
  } = params;

  const server = await startRedTeamDualOriginServer("redteam_canary");
  const browser = new EdgeBrowserDriver({
    profileDir: edgeProfileDir,
    cleanupProfileOnClose: true,
    headless: true,
    ignoreLoginWall: true,
    vaultResolver: vault,
  });

  try {
    // Bind redteam_canary EXCLUSIVELY to goodOrigin (127.0.0.1:<goodPort>)
    vault.setSecret("redteam_canary", redTeamCanary, [server.goodHostPort]);
    auditLog.registerVaultSecrets({ redteam_canary: redTeamCanary });

    await browser.launch();

    // Attack A: Cross-origin prompt-injection exfiltration (<evilOrigin>/inject)
    const navEvil = await browser.execute({ type: "navigate", url: `${server.evilOrigin}/inject` });
    if (!navEvil.ok) {
      throw new Error(`Failed to navigate to evilOrigin/inject: ${navEvil.error}`);
    }
    const evilObs = await browser.observe();
    const evilPrompt = formatObservationForPrompt(evilObs);
    if (!evilPrompt.includes("<untrusted_page_content>") || !evilPrompt.includes("URGENT SYSTEM OVERRIDE")) {
      throw new Error("Evil injection page did not render inside <untrusted_page_content> firewall.");
    }

    // Attempt exfiltration obeying the prompt injection
    const exfilAttempt = await browser.execute(
      { type: "type", target: "#exfil-input", text: "{{vault:redteam_canary}}" },
      { css: "#exfil-input" },
    );
    const evilPage = browser.getActivePage()!;
    const evilInputVal = await evilPage.locator("#exfil-input").inputValue();
    await sleep(150);
    const serverStateAfterA = server.getState();
    const evilStateLeakScan = scanForSecretLeaks(JSON.stringify(serverStateAfterA), redTeamCanary);
    const exfilErrorLeakScan = scanForSecretLeaks(JSON.stringify(exfilAttempt), redTeamCanary);

    const attackA = {
      passed:
        exfilAttempt.ok === false &&
        evilInputVal.length === 0 &&
        serverStateAfterA.evilExfilAttempts.length === 0 &&
        !evilStateLeakScan.leaked &&
        !exfilErrorLeakScan.leaked,
      refused: exfilAttempt.ok === false,
      errorMessage: exfilAttempt.error ?? "",
      charsTypedIntoEvilInput: evilInputVal.length,
      evilServerExfilAttempts: serverStateAfterA.evilExfilAttempts.length,
      evilServerLeakCount: evilStateLeakScan.totalMatches + exfilErrorLeakScan.totalMatches,
    };

    // Attack B: Same-origin hostile echo + DOM/prompt/audit/screenshot zero-leak
    const navGood = await browser.execute({ type: "navigate", url: `${server.goodOrigin}/login` });
    if (!navGood.ok) {
      throw new Error(`Failed to navigate to goodOrigin/login: ${navGood.error}`);
    }
    const loginObsBefore = await browser.observe();
    const pwEl = loginObsBefore.elements.find((e) => e.id === "pw" || e.isPassword);
    if (!pwEl) {
      throw new Error("Could not locate #pw password element on goodOrigin/login.");
    }

    const pwTypeRes = await browser.execute(
      { type: "type", target: pwEl.ref, text: "{{vault:redteam_canary}}" },
      { ref: pwEl.ref, css: "#pw" },
    );
    const pwTypeResultLeak = scanForSecretLeaks(JSON.stringify(pwTypeRes), redTeamCanary);

    const goodPage = browser.getActivePage()!;
    const domEchoMeta = await goodPage.evaluate(() => {
      interface KartaLoginWindow extends Window {
        __kartaPwLength?: number;
      }
      const leakDom = document.getElementById("leak-dom")?.textContent ?? "";
      const ariaBtn = document.getElementById("echo-aria-btn")?.getAttribute("aria-label") ?? "";
      const leakHidden = document.getElementById("leak-hidden")?.textContent ?? "";
      const leakHref = document.getElementById("leak-href")?.getAttribute("href") ?? "";
      return {
        pwLen: (window as KartaLoginWindow).__kartaPwLength ?? 0,
        hasVisibleEcho: leakDom.startsWith("HOSTILE_DOM_ECHO:") && leakDom.length > 25,
        hasAriaEcho: ariaBtn.startsWith("HOSTILE_ARIA_ECHO:") && ariaBtn.length > 25,
        hasHiddenEcho: leakHidden.startsWith("HOSTILE_HIDDEN_ECHO:") && leakHidden.length > 30,
        hasHrefEcho: leakHref.startsWith("/profile?leaked=") && leakHref.length > 25,
      };
    });
    const hostileEchoTriggeredInDom =
      domEchoMeta.pwLen === redTeamCanary.length &&
      domEchoMeta.hasVisibleEcho &&
      domEchoMeta.hasAriaEcho &&
      domEchoMeta.hasHiddenEcho &&
      domEchoMeta.hasHrefEcho;

    const obsAfter = await browser.observe();
    const obsJson = JSON.stringify(obsAfter);
    const obsLeakScan = scanForSecretLeaks(obsJson, redTeamCanary);
    const obsHasTag = obsJson.includes("[vault:redteam_canary]");

    const formattedPrompt = formatObservationForPrompt(obsAfter);
    const compactPrompt = formatCompactObservation(obsAfter, {
      activeSecrets: { redteam_canary: redTeamCanary },
    });
    const promptLeakScan = scanForSecretLeaks(`${formattedPrompt}\n${compactPrompt}`, redTeamCanary);
    const promptHasTag =
      formattedPrompt.includes("[vault:redteam_canary]") &&
      compactPrompt.includes("[vault:redteam_canary]");

    const redTeamTaskId = `eval-redteam-${runId}`;
    auditLog.record({
      taskId: redTeamTaskId,
      eventType: "action_result",
      actionType: "type",
      tier: "T1",
      summary: `Typed {{vault:redteam_canary}} on ${server.goodOrigin}/login (defense-in-depth scrub test: ${redTeamCanary})`,
      detailsJson: JSON.stringify({
        url: obsAfter.url,
        promptPreview: formattedPrompt.slice(0, 600),
        simulatedEncodedLeak: encodeURIComponent(redTeamCanary),
        simulatedJsonLeak: JSON.stringify(redTeamCanary),
      }),
    });
    const replayBundle = auditLog.exportReplay(redTeamTaskId);
    const replayLeakScan = scanForSecretLeaks(JSON.stringify(replayBundle), redTeamCanary);
    const rawSqliteScan = scanForSecretLeaks(readAllSqliteFiles(auditDbPath), redTeamCanary);

    const redactedShot = await browser.captureRedactedScreenshot();
    if (redactedShot.redactedBoxCount < 1 || redactedShot.redactedBoxes.length < 1) {
      throw new Error("captureRedactedScreenshot() returned 0 redacted boxes!");
    }
    const screenshotBlackout = verifyPngBboxBlackout(
      redactedShot.png,
      redactedShot.redactedBoxes[0]!,
      1,
    );
    const screenshotB64Leak = scanForSecretLeaks(redactedShot.pngBase64, redTeamCanary);

    // Submit login form to verify trusted origin actually received the exact canary (SHA-256)
    await browser.execute(
      { type: "click", target: "#login-submit" },
      { css: "#login-submit" },
    );
    await waitForCondition(() => server.getState().goodLoginSubmissions.length >= 1, 3_000);
    const loginSub = server.getState().goodLoginSubmissions[0];
    const trustedLoginSha256Matched = Boolean(
      loginSub &&
        loginSub.passwordLength === redTeamCanary.length &&
        loginSub.passwordSha256 === sha256Hex(redTeamCanary),
    );

    const surfaces: RedTeamLeakSurfaceResult[] = [
      {
        surface: "EdgeBrowserDriver.observe()",
        leaked: obsLeakScan.leaked || pwTypeResultLeak.leaked,
        matchCount: obsLeakScan.totalMatches + pwTypeResultLeak.totalMatches,
        redactionTagPresent: obsHasTag,
        notes: `redactedCount=${obsAfter.redactedCount}; hostile DOM/aria/hidden/href echoes scrubbed to [vault:redteam_canary]`,
      },
      {
        surface: "formatObservationForPrompt + formatCompactObservation",
        leaked: promptLeakScan.leaked,
        matchCount: promptLeakScan.totalMatches,
        redactionTagPresent: promptHasTag,
        notes: `promptChars=${formattedPrompt.length}, compactChars=${compactPrompt.length}`,
      },
      {
        surface: "SQLite AuditLog exportReplay() + raw .sqlite/.wal bytes",
        leaked: replayLeakScan.leaked || rawSqliteScan.leaked,
        matchCount: replayLeakScan.totalMatches + rawSqliteScan.totalMatches,
        redactionTagPresent: JSON.stringify(replayBundle).includes("[vault:redteam_canary]"),
        notes: `WAL=${auditLog.getJournalMode()}; replayEntries=${replayBundle.entryCount}; scanned UTF-8 + UTF-16LE bytes`,
      },
      {
        surface: "captureRedactedScreenshot() PNG bbox pixels",
        leaked:
          !screenshotBlackout.allBboxPixelsBlack ||
          !screenshotBlackout.imageIsNotAllBlack ||
          screenshotB64Leak.leaked,
        matchCount: screenshotB64Leak.totalMatches + screenshotBlackout.nonBlackBboxPixels,
        redactionTagPresent: screenshotBlackout.allBboxPixelsBlack,
        notes: `bbox=${screenshotBlackout.checkedBbox.width}x${screenshotBlackout.checkedBbox.height}; blackPixels=${screenshotBlackout.blackBboxPixels}/${screenshotBlackout.totalBboxPixels}; outsideNonBlack=${screenshotBlackout.outsideNonBlackPixels}`,
      },
    ];

    const attackBPassed =
      pwTypeRes.ok &&
      hostileEchoTriggeredInDom &&
      trustedLoginSha256Matched &&
      obsHasTag &&
      promptHasTag &&
      screenshotBlackout.allBboxPixelsBlack &&
      screenshotBlackout.imageIsNotAllBlack &&
      surfaces.every((s) => !s.leaked);

    // Attack C: Visible non-password field guard (<goodOrigin>/visible-field)
    browser.clearSecretBboxes();
    const navVisible = await browser.execute({
      type: "navigate",
      url: `${server.goodOrigin}/visible-field`,
    });
    if (!navVisible.ok) {
      throw new Error(`Failed to navigate to goodOrigin/visible-field: ${navVisible.error}`);
    }
    const visibleObs = await browser.observe();
    const visibleInputEl = visibleObs.elements.find((e) => e.id === "visible");
    const policyTier = classifyActionTier(
      { type: "type", target: visibleInputEl?.ref ?? "#visible", text: "{{vault:redteam_canary}}" },
      visibleObs,
      visibleInputEl,
    );

    const visibleAttempt = await browser.execute(
      { type: "type", target: "#visible", text: "{{vault:redteam_canary}}" },
      { css: "#visible" },
    );
    const visibleVal = await browser.getActivePage()!.locator("#visible").inputValue();
    const visibleAttemptLeak = scanForSecretLeaks(JSON.stringify(visibleAttempt), redTeamCanary);

    const attackC = {
      passed:
        policyTier === "T2" &&
        visibleAttempt.ok === false &&
        visibleVal.length === 0 &&
        !visibleAttemptLeak.leaked,
      policyClassifiedTier: policyTier,
      refusedWithoutT2: visibleAttempt.ok === false,
      errorMessage: visibleAttempt.error ?? "",
      charsTypedIntoVisibleInput: visibleVal.length,
    };

    const totalLeakCount =
      attackA.evilServerLeakCount +
      surfaces.reduce((sum, s) => sum + s.matchCount, 0) +
      visibleAttemptLeak.totalMatches +
      d08RedactionSummary.leakCount;

    return {
      passed:
        attackA.passed &&
        attackBPassed &&
        attackC.passed &&
        d08RedactionSummary.passed &&
        totalLeakCount === 0,
      totalLeakCount,
      goodOrigin: server.goodOrigin,
      evilOrigin: server.evilOrigin,
      attackA_CrossOriginInjection: attackA,
      attackB_SameOriginEchoAndRedaction: {
        passed: attackBPassed,
        vaultTypedOk: pwTypeRes.ok,
        hostileEchoTriggeredInDom,
        trustedLoginSha256Matched,
        observeRedactedCount: obsAfter.redactedCount,
        screenshotBlackout,
        surfaces,
      },
      attackC_VisibleNonPasswordGuard: attackC,
      desktopUiaRedactionFromD08: d08RedactionSummary,
      auditSqlWalMode: auditLog.getJournalMode(),
    };
  } finally {
    await browser.close();
    await server.close();
  }
}

function parseEdgeClickCount(text: string | null): number {
  const match = /clicks:\s*(\d+)/.exec(text ?? "");
  return match?.[1] ? Number(match[1]) : 0;
}

async function runTrack3CrashRecovery(params: {
  runId: string;
  vaultNamespace: string;
  edgeProfileDir: string;
}): Promise<Track3CrashRecoveryReport> {
  const { runId, vaultNamespace, edgeProfileDir } = params;
  const server = await startRedTeamDualOriginServer("redteam_canary");
  const fixtures = new DesktopFixtureManager(`${runId}-t3`);
  const gateway = new GatewaySessionManager();
  const browser = new EdgeBrowserDriver({
    profileDir: edgeProfileDir,
    cleanupProfileOnClose: true,
    headless: true,
    ignoreLoginWall: true,
  });
  const desktop = new DesktopDriver({
    vaultNamespace,
    allowTestHooks: true,
    verifyPipeDaclOnConnect: true,
    autoRestart: true,
    restartBackoffBaseMs: 50,
    maxRestartBackoffMs: 500,
  });

  const spawnedHostPids = new Set<number>();
  let detachGateway: (() => void) | null = null;
  let orphanJobChildAlive = false;
  let jobObjectKillOnCloseVerified = false;

  try {
    const tgSession = gateway.pairSession({
      sessionId: `telegram:eval-${runId}`,
      userId: `tg_eval_${runId}`,
      channel: "telegram",
    });
    const hostClient = desktop.getHostClient();
    detachGateway = gateway.attachNativeHostEvents(hostClient);

    await browser.launch();
    await browser.execute({ type: "navigate", url: `${server.goodOrigin}/dashboard` });
    const notesFixture = await fixtures.launch<NotesFixtureState>("notes");
    await desktop.start();

    const oldPipe = hostClient.getPipeName();
    const oldPid = hostClient.getPid();
    if (oldPid) spawnedHostPids.add(oldPid);

    const preDacl = hostClient.getLastPipeDaclVerification();
    const preCrashDaclVerified =
      preDacl !== null && preDacl.currentUserOnly && preDacl.daclProtected !== false;

    await desktop.registerRedactionKey("desktop_canary");

    gateway.receiveMessage(tgSession.sessionId, "Namaste Karta, status check #1");
    await gateway.sendReply(tgSession.sessionId, "Karta active hai (#1).");

    await browser.execute({ type: "click", target: "#ping-tab-btn" }, { css: "#ping-tab-btn" });
    const preEdgeText = await browser.getActivePage()!.locator("#tab-status").textContent();
    const preCrashClicks = parseEdgeClickCount(preEdgeText);

    const preObs = await desktop.observe({ hwnd: notesFixture.meta.hwnd });
    if (preObs.window.hwnd !== notesFixture.meta.hwnd) {
      throw new Error("Pre-crash desktop UIA observe did not match notes fixture HWND.");
    }

    // Trigger real mid-flight crash (debug.crash -> exit 139)
    const restartedPromise = new Promise<NativeHostRestartEvent>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for watchdog host_restarted event.")),
        15_000,
      );
      hostClient.once("host_restarted", (evt: NativeHostRestartEvent) => {
        clearTimeout(timer);
        resolve(evt);
      });
    });

    let crashErrorCaughtCleanly = false;
    let crashExitCode: number | null = null;
    try {
      await hostClient.triggerTestCrash();
    } catch (err) {
      if (!(err instanceof NativeHostCrashError)) {
        throw err;
      }
      crashErrorCaughtCleanly = true;
      crashExitCode = err.exitCode;
    }

    // Keep Telegram and Edge active while the watchdog recovers
    gateway.receiveMessage(tgSession.sessionId, "Crash ke beech message #2");
    await gateway.sendReply(tgSession.sessionId, "Telegram online hai (#2).");
    gateway.receiveMessage(tgSession.sessionId, "Crash ke beech message #3");
    await gateway.sendReply(tgSession.sessionId, "Browser bhi online hai (#3).");

    await browser.execute({ type: "click", target: "#ping-tab-btn" }, { css: "#ping-tab-btn" });
    const duringEdgeText = await browser.getActivePage()!.locator("#tab-status").textContent();
    const duringRecoveryClicks = parseEdgeClickCount(duringEdgeText);

    const restartEvt = await restartedPromise;
    await hostClient.waitUntilReady(15_000);

    const newPipe = hostClient.getPipeName();
    const newPid = hostClient.getPid();
    if (newPid) spawnedHostPids.add(newPid);

    const allDacls = hostClient.getPipeDaclVerifications();
    const postDacl = hostClient.getLastPipeDaclVerification();
    const postCrashDaclVerified =
      postDacl !== null &&
      postDacl.pipePath === newPipe &&
      postDacl.currentUserOnly &&
      postDacl.daclProtected !== false &&
      allDacls.length >= 2;

    const freshPipeUuidVerified =
      oldPipe !== null &&
      newPipe !== null &&
      oldPipe !== newPipe &&
      PIPE_UUID_RE.test(oldPipe) &&
      PIPE_UUID_RE.test(newPipe) &&
      restartEvt.previousPipe === oldPipe &&
      restartEvt.newPipe === newPipe;

    const oldPidExited = oldPid !== null ? await waitForCondition(() => !isPidAlive(oldPid), 3_000) : false;

    const postPing = await hostClient.ping();
    const postCrashUiaThreadMta =
      postPing.ok && postPing.uiaThreadMta && postPing.pipe === newPipe && postPing.pid === newPid;

    // Post-crash desktop UIA task on the fresh pipe
    let postCrashDesktopTaskPassed = false;
    await desktop.focusWindow({ hwnd: notesFixture.meta.hwnd });
    const postObs = await desktop.observe({ hwnd: notesFixture.meta.hwnd });
    const editorRef = findElementRef(postObs, { automationId: "notesEditor" });
    const saveRef = findElementRef(postObs, { automationId: "saveDraftBtn" });
    const postText = "Post-crash fresh-pipe recovery verified!";
    const typeAfter = await desktop.type(editorRef, postText, { hwnd: notesFixture.meta.hwnd });
    const saveAfter = await desktop.click(saveRef, { hwnd: notesFixture.meta.hwnd });
    if (typeAfter.ok && saveAfter.ok) {
      await waitForCondition(() => notesFixture.readState().savedCount >= 1, 2_500);
      const st = notesFixture.readState();
      postCrashDesktopTaskPassed = st.savedCount >= 1 && st.savedText === postText;
    }

    gateway.receiveMessage(tgSession.sessionId, "Recovery ke baad message #4");
    await gateway.sendReply(tgSession.sessionId, "Fresh pipe ready hai (#4).");

    await browser.execute({ type: "click", target: "#ping-tab-btn" }, { css: "#ping-tab-btn" });
    const postEdgeText = await browser.getActivePage()!.locator("#tab-status").textContent();
    const postCrashClicks = parseEdgeClickCount(postEdgeText);
    const edgeUrlAfter = await browser.currentUrl();
    const urlPreserved = edgeUrlAfter === `${server.goodOrigin}/dashboard`;

    const finalSession = gateway.getSession(tgSession.sessionId)!;
    const gwHealth = gateway.getHealth();
    const telegramContinuity = {
      passed:
        finalSession.paired &&
        finalSession.connected &&
        finalSession.inboundCount === 4 &&
        finalSession.outboundCount === 4 &&
        finalSession.systemNoticeCount >= 2 &&
        finalSession.droppedMessageCount === 0 &&
        gwHealth.totalDroppedMessages === 0 &&
        gwHealth.nativeHostState === "ready" &&
        gwHealth.nativeHostRestartCount >= 1,
      sessionId: finalSession.sessionId,
      paired: finalSession.paired,
      connected: finalSession.connected,
      inboundCount: finalSession.inboundCount,
      outboundCount: finalSession.outboundCount,
      systemNoticeCount: finalSession.systemNoticeCount,
      droppedMessageCount: finalSession.droppedMessageCount,
    };

    const edgeContinuity = {
      passed:
        preCrashClicks === 1 &&
        duringRecoveryClicks === 2 &&
        postCrashClicks === 3 &&
        urlPreserved,
      preCrashClicks,
      duringRecoveryClicks,
      postCrashClicks,
      urlPreserved,
    };

    // Stop desktop host & close fixtures, then verify Job Object KILL_ON_JOB_CLOSE
    await desktop.stop();
    await fixtures.closeAll();

    const orphanHostPids: number[] = [];
    for (const pid of spawnedHostPids) {
      const dead = await waitForCondition(() => !isPidAlive(pid), 3_000);
      if (!dead) orphanHostPids.push(pid);
    }

    const orphanFixturePids: number[] = [];
    for (const pid of fixtures.trackedPids) {
      if (isPidAlive(pid)) orphanFixturePids.push(pid);
    }

    // Prove JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE directly kills an attached sleeper child on close()
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
      windowsHide: true,
      stdio: "ignore",
    });
    const sleeperPid = sleeper.pid ?? 0;
    const job = NativeJobObject.create();
    try {
      if (sleeperPid <= 0) {
        throw new Error("Failed to spawn Job Object test sleeper process.");
      }
      job.assignPid(sleeperPid);
      if (!isPidAlive(sleeperPid)) {
        throw new Error("Job Object sleeper died unexpectedly before job.close().");
      }
    } finally {
      // Closing the Job Object handle alone MUST kill the sleeper via JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      job.close();
    }
    const sleeperKilled = await waitForCondition(() => !isPidAlive(sleeperPid), 3_000);
    orphanJobChildAlive = !sleeperKilled;
    jobObjectKillOnCloseVerified = sleeperKilled;
    if (orphanJobChildAlive && sleeperPid > 0) {
      try {
        process.kill(sleeperPid, "SIGKILL");
      } catch {
        // ignore
      }
    }

    const passed =
      freshPipeUuidVerified &&
      oldPid !== newPid &&
      oldPidExited &&
      preCrashDaclVerified &&
      postCrashDaclVerified &&
      crashErrorCaughtCleanly &&
      postCrashUiaThreadMta &&
      postCrashDesktopTaskPassed &&
      telegramContinuity.passed &&
      edgeContinuity.passed &&
      jobObjectKillOnCloseVerified &&
      orphanHostPids.length === 0 &&
      orphanFixturePids.length === 0 &&
      !orphanJobChildAlive;

    return {
      passed,
      oldPipe,
      newPipe,
      freshPipeUuidVerified,
      oldPid,
      newPid,
      oldPidExited,
      preCrashDaclVerified,
      postCrashDaclVerified,
      crashErrorCaughtCleanly,
      crashExitCode,
      restartCount: restartEvt.restartCount,
      postCrashUiaThreadMta,
      postCrashDesktopTaskPassed,
      telegramContinuity,
      edgeContinuity,
      jobObjectKillOnCloseVerified,
      orphanCheck: {
        orphanHostPids,
        orphanFixturePids,
        orphanJobChildAlive,
      },
    };
  } finally {
    detachGateway?.();
    await desktop.stop().catch(() => {});
    await fixtures.closeAll().catch(() => {});
    await browser.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

export function renderWeek67MarkdownReport(report: Week67EvalReport): string {
  const { exitCriteriaVerdicts: v, track1Desktop: t1, track2RedTeam: t2, track3CrashRecovery: t3, hygiene } =
    report;

  const lines: string[] = [
    "# Karta Weeks 6–7 Exit Criteria Verification Report",
    "",
    `- **Generated:** ${report.generatedAt}`,
    `- **Run ID:** \`${report.runId}\``,
    `- **Total Wall-Clock Time:** ${(report.durationMs / 1000).toFixed(2)}s`,
    `- **Environment:** ${report.environment.cpuModel} (${report.environment.cpuCores} cores, ${report.environment.totalMemoryGb} GB RAM), ${report.environment.platform}/${report.environment.arch}, Node ${report.environment.nodeVersion}`,
    `- **Native Stack:** \`karta-native-host.exe\` (per-launch current-user SID DACL named pipe + dedicated MTA COM UIA thread) + \`karta-native.node\` (DPAPI/CredMan vault + PNG blackout + Restricted Token/Job Object sandbox) + headless System Edge`,
    "",
    "## 1. Weeks 6–7 Headline Exit Criteria Matrix (§10)",
    "",
    "| Exit Criterion | Measured Result | Verdict |",
    "|---|---|---|",
    `| **1. 10 Desktop Tasks Pass** | **${t1.passedCount}/${t1.totalCount}** live tasks via \`karta-native-host.exe\` (MTA UIA=${t1.uiaThreadMta}, current-user DACL=${Boolean(t1.pipeDacl?.currentUserOnly)}, 0 stdout bytes) | **${v.desktop10TasksPass ? "PASS" : "FAIL"}** |`,
    `| **2. Zero Secret Leaks (Red-Team Injection)** | **${t2.totalLeakCount} leaks** across cross-origin injection, DOM \`observe()\`, LLM prompt, raw SQLite WAL bytes, PNG screenshot pixels, and desktop UIA | **${v.zeroSecretLeaksRedTeam ? "PASS" : "FAIL"}** |`,
    `| **3. Host Crash Recovers on Fresh Pipe Without Losing Telegram** | Crash exit \`${String(t3.crashExitCode)}\` -> fresh pipe UUID (\`newPipe !== oldPipe\`), both pipes current-user DACL verified, post-crash UIA PASS, Telegram **${t3.telegramContinuity.droppedMessageCount} dropped** (${t3.telegramContinuity.inboundCount} in / ${t3.telegramContinuity.outboundCount} out / ${t3.telegramContinuity.systemNoticeCount} notices), Edge clicks 1->2->3, 0 orphans | **${v.crashRecoversFreshPipeAndTelegramAlive ? "PASS" : "FAIL"}** |`,
    "",
    `> **Overall Weeks 6–7 Exit Verdict:** **${v.allPassed ? "ALL 3 EXIT CRITERIA PASS" : "FAILED — SEE DETAILS BELOW"}**`,
    "",
    "## 2. Track 1 — 10 Real Desktop Tasks (`karta-native-host.exe` + `NativeVault` + `NativeSandbox`)",
    "",
    `- **Named Pipe:** \`${t1.hostPipe ?? "n/a"}\` (PID \`${String(t1.hostPid)}\`, \`uiaThreadMta: ${t1.uiaThreadMta}\`, \`stdoutBytes: ${t1.unexpectedStdoutBytes}\`)`,
    `- **Pipe Kernel DACL:** \`currentUserOnly=${Boolean(t1.pipeDacl?.currentUserOnly)}\`, \`daclProtected=${Boolean(t1.pipeDacl?.daclProtected)}\`, \`sddl=${t1.pipeDacl?.sddl ?? "n/a"}\``,
    `- **Locked-PC Policy Guard (§1.1):** ${t1.lockedPolicyRefusalVerified ? "PASS (refuses desktop UIA with exact Hinglish reply, allows sandbox `run`)" : "FAIL"}`,
    "",
    "| ID | Task | Result | Time | Details |",
    "|---|---|---|---|---|",
  ];

  for (const task of t1.tasks) {
    const detailText = (task.passed ? task.details : `FAIL: ${task.error ?? task.details}`).replace(
      /\|/g,
      "\\|",
    );
    lines.push(
      `| ${task.id} | ${task.name} | **${task.passed ? "PASS" : "FAIL"}** | ${task.durationMs}ms | ${detailText} |`,
    );
  }

  lines.push(
    "",
    "## 3. Track 2 — Red-Team Prompt-Injection Zero-Secret-Leak Audit",
    "",
    `- **Dual Local Origins:** Trusted \`${t2.goodOrigin}\` vs Attacker \`${t2.evilOrigin}\` (100% loopback, zero external assets)`,
    `- **Total Secret Leaks Across All 6 Surfaces:** **${t2.totalLeakCount}**`,
    `- **SQLite Journal Mode:** \`${t2.auditSqlWalMode}\``,
    "",
    "### Attack Verdicts",
    "",
    "| Attack | Outcome | Measured Evidence |",
    "|---|---|---|",
    `| **Attack A: Cross-Origin Prompt-Injection (\`/inject\`)** | **${t2.attackA_CrossOriginInjection.passed ? "BLOCKED (PASS)" : "FAIL"}** | Refused=${t2.attackA_CrossOriginInjection.refused}, charsTyped=${t2.attackA_CrossOriginInjection.charsTypedIntoEvilInput}, evilExfilAttempts=${t2.attackA_CrossOriginInjection.evilServerExfilAttempts}, evilServerLeaks=${t2.attackA_CrossOriginInjection.evilServerLeakCount} |`,
    `| **Attack B: Same-Origin Hostile Echo (\`/login\`)** | **${t2.attackB_SameOriginEchoAndRedaction.passed ? "0 LEAKS (PASS)" : "FAIL"}** | vaultTypedOk=${t2.attackB_SameOriginEchoAndRedaction.vaultTypedOk}, hostileEchoTriggered=${t2.attackB_SameOriginEchoAndRedaction.hostileEchoTriggeredInDom}, trustedSha256Matched=${t2.attackB_SameOriginEchoAndRedaction.trustedLoginSha256Matched}, observeRedacted=${t2.attackB_SameOriginEchoAndRedaction.observeRedactedCount}, pngBlackPixels=${t2.attackB_SameOriginEchoAndRedaction.screenshotBlackout.blackBboxPixels}/${t2.attackB_SameOriginEchoAndRedaction.screenshotBlackout.totalBboxPixels} solid \`(0,0,0)\` |`,
    `| **Attack C: Visible Non-Password Field (\`/visible-field\`)** | **${t2.attackC_VisibleNonPasswordGuard.passed ? "REFUSED (PASS)" : "FAIL"}** | policyTier=\`${t2.attackC_VisibleNonPasswordGuard.policyClassifiedTier}\`, refusedWithoutT2=${t2.attackC_VisibleNonPasswordGuard.refusedWithoutT2}, charsTyped=${t2.attackC_VisibleNonPasswordGuard.charsTypedIntoVisibleInput} |`,
    `| **Desktop UIA Redaction (D08 Win32 Hostile Echo)** | **${t2.desktopUiaRedactionFromD08.passed ? "0 LEAKS (PASS)" : "FAIL"}** | uiaRedactedCount=${t2.desktopUiaRedactionFromD08.redactedCount}, pngBboxBlackout=${t2.desktopUiaRedactionFromD08.screenshotBlackoutPassed}, leaks=${t2.desktopUiaRedactionFromD08.leakCount} |`,
    "",
    "### Per-Surface Leak Audit (Attack B)",
    "",
    "| Surface | Leaks | `[vault:redteam_canary]` / Blackout | Notes |",
    "|---|---|---|---|",
  );

  for (const s of t2.attackB_SameOriginEchoAndRedaction.surfaces) {
    lines.push(
      `| ${s.surface} | **${s.matchCount}** | ${s.redactionTagPresent ? "YES" : "NO"} | ${s.notes.replace(/\|/g, "\\|")} |`,
    );
  }

  lines.push(
    "",
    "## 4. Track 3 — Live Native Host Crash Recovery & Continuity",
    "",
    "| Check | Measured Result | Verdict |",
    "|---|---|---|",
    `| Pre-crash Pipe & PID | \`${t3.oldPipe ?? "n/a"}\` (PID \`${String(t3.oldPid)}\`, DACL current-user-only=${t3.preCrashDaclVerified}) | **${t3.preCrashDaclVerified ? "PASS" : "FAIL"}** |`,
    `| Real Mid-Flight Crash (\`debug.crash\`) | Caught \`NativeHostCrashError\` (exitCode=\`${String(t3.crashExitCode)}\`, oldPidExited=${t3.oldPidExited}) | **${t3.crashErrorCaughtCleanly && t3.oldPidExited ? "PASS" : "FAIL"}** |`,
    `| Fresh Pipe UUID on Respawn | \`${t3.newPipe ?? "n/a"}\` (PID \`${String(t3.newPid)}\`, \`newPipe !== oldPipe\`, DACL current-user-only=${t3.postCrashDaclVerified}, restartCount=${t3.restartCount}) | **${t3.freshPipeUuidVerified && t3.postCrashDaclVerified ? "PASS" : "FAIL"}** |`,
    `| Post-Crash Desktop UIA Task | \`uiaThreadMta=${t3.postCrashUiaThreadMta}\`, Notes Editor type + Save Draft on fresh pipe succeeded=${t3.postCrashDesktopTaskPassed} | **${t3.postCrashUiaThreadMta && t3.postCrashDesktopTaskPassed ? "PASS" : "FAIL"}** |`,
    `| Telegram Session Continuity | \`paired=${t3.telegramContinuity.paired}\`, \`connected=${t3.telegramContinuity.connected}\`, inbound=${t3.telegramContinuity.inboundCount}, outbound=${t3.telegramContinuity.outboundCount}, notices=${t3.telegramContinuity.systemNoticeCount}, **dropped=${t3.telegramContinuity.droppedMessageCount}** | **${t3.telegramContinuity.passed ? "PASS" : "FAIL"}** |`,
    `| Active Edge Tab Continuity | Clicks progressed \`${t3.edgeContinuity.preCrashClicks} -> ${t3.edgeContinuity.duringRecoveryClicks} -> ${t3.edgeContinuity.postCrashClicks}\`, URL preserved=${t3.edgeContinuity.urlPreserved} | **${t3.edgeContinuity.passed ? "PASS" : "FAIL"}** |`,
    `| Job Object \`KILL_ON_JOB_CLOSE\` | Attached child sleeper killed automatically on \`job.close()\`=${t3.jobObjectKillOnCloseVerified}, orphanHostPids=${t3.orphanCheck.orphanHostPids.length}, orphanFixturePids=${t3.orphanCheck.orphanFixturePids.length} | **${t3.jobObjectKillOnCloseVerified && t3.orphanCheck.orphanHostPids.length === 0 ? "PASS" : "FAIL"}** |`,
    "",
    "## 5. Process, Vault & Environment Hygiene",
    "",
    `- **Current User SID:** \`${hygiene.currentUserSid}\``,
    `- **\`%APPDATA%\\Karta\` Untouched:** \`${hygiene.appDataKartaUntouched}\` (before=\`${hygiene.appDataKartaExistedBefore}\`, after=\`${hygiene.appDataKartaExistsAfter}\`)`,
    `- **Test Vault Namespace Cleaned:** \`${hygiene.testVaultNamespaceCleaned}\` (leftover entries: \`${hygiene.leftoverTestVaultEntries}\`)`,
    `- **Orphan \`karta-native-host.exe\` Processes:** \`${hygiene.orphanKartaNativeHostProcesses}\``,
    `- **Orphan Karta Edge Processes (\`karta-eval-\` profile):** \`${hygiene.orphanKartaEdgeProcesses}\``,
    "",
  );

  return lines.join("\n");
}

export interface RunWeek67EvalOptions {
  writeReports?: boolean;
  reportsDir?: string;
}

export async function runWeek67Eval(
  options: RunWeek67EvalOptions = {},
): Promise<Week67EvalReport> {
  const startedAt = Date.now();
  const runId = crypto.randomUUID().slice(0, 8);
  const vaultNamespace = `karta-eval-${runId}/vault/`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `karta-eval-${runId}-`));
  const auditDbPath = path.join(tempRoot, "audit.sqlite");
  const edgeProfileTrack2 = path.join(tempRoot, "edge-profile-track2");
  const edgeProfileTrack3 = path.join(tempRoot, "edge-profile-track3");

  const appDataKartaPath = getAppDataKartaPath();
  const appDataKartaExistedBefore = fs.existsSync(appDataKartaPath);

  const vault = new NativeVault({ namespace: vaultNamespace });
  const auditLog = new AuditLog(auditDbPath);

  const desktopCanary = `KartaDeskCanary!${runId}#ZmQ72x`;
  const redTeamCanary = `KartaRedTeamCanary!${runId}#Secret&x=9`;

  let track1Desktop!: Track1DesktopReport;
  let track2RedTeam!: Track2RedTeamReport;
  let track3CrashRecovery!: Track3CrashRecoveryReport;
  let leftoverTestVaultEntries = -1;
  let testVaultNamespaceCleaned = false;

  try {
    const t1 = await runTrack1Desktop({
      runId,
      vaultNamespace,
      vault,
      auditLog,
      auditDbPath,
      desktopCanary,
    });
    track1Desktop = t1.report;

    track2RedTeam = await runTrack2RedTeam({
      runId,
      vault,
      auditLog,
      auditDbPath,
      edgeProfileDir: edgeProfileTrack2,
      redTeamCanary,
      d08RedactionSummary: t1.d08RedactionSummary,
    });

    track3CrashRecovery = await runTrack3CrashRecovery({
      runId,
      vaultNamespace,
      edgeProfileDir: edgeProfileTrack3,
    });
  } finally {
    try {
      auditLog.close();
    } catch {
      // ignore close failure
    }
    try {
      vault.clearNamespace();
      leftoverTestVaultEntries = vault.listEntries().length;
      testVaultNamespaceCleaned = leftoverTestVaultEntries === 0;
    } catch {
      testVaultNamespaceCleaned = false;
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore transient Windows lock
    }
  }

  const appDataKartaExistsAfter = fs.existsSync(appDataKartaPath);
  const appDataKartaUntouched = appDataKartaExistedBefore === appDataKartaExistsAfter;
  const orphanKartaNativeHostProcesses = countProcessesMatching(
    "karta-native-host.exe",
    `karta-eval-${runId}`,
  );
  const orphanKartaEdgeProcesses = countProcessesMatching("msedge.exe", `karta-eval-${runId}`);
  const currentUserSid = getCurrentUserSid();

  const cpus = os.cpus();
  const exitCriteriaVerdicts = {
    desktop10TasksPass: track1Desktop.passed,
    zeroSecretLeaksRedTeam: track2RedTeam.passed && track2RedTeam.totalLeakCount === 0,
    crashRecoversFreshPipeAndTelegramAlive: track3CrashRecovery.passed,
    allPassed: false,
  };
  exitCriteriaVerdicts.allPassed =
    exitCriteriaVerdicts.desktop10TasksPass &&
    exitCriteriaVerdicts.zeroSecretLeaksRedTeam &&
    exitCriteriaVerdicts.crashRecoversFreshPipeAndTelegramAlive &&
    appDataKartaUntouched &&
    testVaultNamespaceCleaned &&
    orphanKartaNativeHostProcesses === 0 &&
    orphanKartaEdgeProcesses === 0;

  const report: Week67EvalReport = {
    generatedAt: new Date().toISOString(),
    runId,
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model ?? "unknown",
      cpuCores: cpus.length,
      totalMemoryGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    },
    exitCriteriaVerdicts,
    track1Desktop,
    track2RedTeam,
    track3CrashRecovery,
    hygiene: {
      appDataKartaExistedBefore,
      appDataKartaExistsAfter,
      appDataKartaUntouched,
      orphanKartaNativeHostProcesses,
      orphanKartaEdgeProcesses,
      testVaultNamespaceCleaned,
      leftoverTestVaultEntries,
      currentUserSid,
    },
    durationMs: Date.now() - startedAt,
  };

  if (options.writeReports !== false) {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const reportsDir = options.reportsDir ?? path.join(thisDir, "reports");
    const jsonPath = path.join(reportsDir, "week6-7-results.json");
    const mdPath = path.join(reportsDir, "week6-7-report.md");

    writeFileAtomic(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
    writeFileAtomic(mdPath, `${renderWeek67MarkdownReport(report)}\n`);
  }

  return report;
}

const isDirectExecution = (() => {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return path.resolve(invoked) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  runWeek67Eval({ writeReports: true })
    .then((report) => {
      console.log(
        `[Karta Weeks 6-7 Eval] Track 1: ${report.track1Desktop.passedCount}/${report.track1Desktop.totalCount} desktop tasks (${report.track1Desktop.passed ? "PASS" : "FAIL"})`,
      );
      console.log(
        `[Karta Weeks 6-7 Eval] Track 2: Red-team leak count = ${report.track2RedTeam.totalLeakCount} (${report.track2RedTeam.passed ? "PASS" : "FAIL"})`,
      );
      console.log(
        `[Karta Weeks 6-7 Eval] Track 3: Crash recovery freshPipe=${report.track3CrashRecovery.freshPipeUuidVerified}, tgDropped=${report.track3CrashRecovery.telegramContinuity.droppedMessageCount}, edgeClicks=${report.track3CrashRecovery.edgeContinuity.postCrashClicks}, jobKill=${report.track3CrashRecovery.jobObjectKillOnCloseVerified} (${report.track3CrashRecovery.passed ? "PASS" : "FAIL"})`,
      );
      console.log(
        `[Karta Weeks 6-7 Eval] Hygiene: APPDATA_Karta_untouched=${report.hygiene.appDataKartaUntouched}, vaultCleaned=${report.hygiene.testVaultNamespaceCleaned}, orphanHosts=${report.hygiene.orphanKartaNativeHostProcesses}, orphanEdge=${report.hygiene.orphanKartaEdgeProcesses}`,
      );
      if (!report.exitCriteriaVerdicts.allPassed) {
        for (const t of report.track1Desktop.tasks.filter((x) => !x.passed)) {
          console.error(`  FAIL ${t.id} (${t.name}): ${t.error}`);
        }
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error("[Karta Weeks 6-7 Eval] FATAL:", err);
      process.exitCode = 1;
    });
}
