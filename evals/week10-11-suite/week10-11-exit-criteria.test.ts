import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  REPORT_JSON_PATH,
  REPORT_MD_PATH,
  renderWeek1011MarkdownReport,
  runEc1PortableLiteZeroKey,
  runEc2TaskSchedulerAndSigning,
  runEc3KillSwitchZeroOrphans,
  runEc4TelegramRemoteAndRedaction,
  type Week1011EvalReport,
} from "./run-week10-11-eval.js";
import {
  getRealAppDataKartaPath,
  isPidAlive,
  listKartaScheduledTasks,
  snapshotDirState,
} from "./helpers.js";

const appDataBeforeSuite = snapshotDirState(getRealAppDataKartaPath());
const trackedSpawnedPids = new Set<number>();

describe("Weeks 10-11 Exit Criteria Integration Suite (EC1-EC4 + Hygiene + Report Consistency)", () => {
  it("EC1: Fresh 8 GB Lite CPU-only zero-key portable-Node run passes with 0 cloud network calls", async () => {
    const ec1 = await runEc1PortableLiteZeroKey();
    if (ec1.portableDaemonLive.pid > 0) {
      trackedSpawnedPids.add(ec1.portableDaemonLive.pid);
    }

    expect(ec1.bundleManifest.portableNode).toBe(true);
    expect(ec1.bundleManifest.nodeSea).toBe(false);
    expect(ec1.bundleManifest.seaConfigAbsent).toBe(true);
    expect(ec1.bundleManifest.checksumMismatchCount).toBe(0);
    expect(ec1.bundleManifest.sideBySideAddonPresent).toBe(true);
    expect(ec1.bundleManifest.sideBySideHostPresent).toBe(true);
    expect(ec1.bundleManifest.defaultConfigLocalOnly).toBe(true);

    expect(ec1.tierClassification.lite8GbCtx8192).toBe(true);
    expect(ec1.tierClassification.standard16GbCtx16384).toBe(true);
    expect(ec1.tierClassification.gpuCudaDetected).toBe(true);
    expect(ec1.tierClassification.overrideRespected).toBe(true);
    expect(ec1.tierClassification.portableCliTierJsonOk).toBe(true);

    expect(ec1.portableDaemonLive.pipeDacl?.currentUserOnly).toBe(true);
    expect(ec1.portableDaemonLive.pipeDacl?.daclProtected).toBe(true);
    expect(ec1.portableDaemonLive.stopEventDacl?.currentUserOnly).toBe(true);
    expect(ec1.portableDaemonLive.stopEventDacl?.daclProtected).toBe(true);
    expect(ec1.portableDaemonLive.localOnlyMode).toBe(true);
    expect(ec1.portableDaemonLive.configuredCloudProviders).toEqual([]);
    expect(ec1.portableDaemonLive.nonOsiLicenseGateEnforced).toBe(true);
    expect(ec1.portableDaemonLive.osiModelNoGate).toBe(true);
    expect(ec1.portableDaemonLive.localGgufZeroGateBypassed).toBe(true);
    expect(ec1.portableDaemonLive.taskCompletedLocalOnly).toBe(true);
    expect(ec1.portableDaemonLive.taskCloudSteps).toBe(0);
    expect(ec1.portableDaemonLive.upgradeTipShownExactCopy).toBe(true);
    expect(ec1.portableDaemonLive.upgradeTipDismissed).toBe(true);
    expect(ec1.portableDaemonLive.exitedCleanly).toBe(true);

    expect(ec1.liveLocalLfm3Run.executed).toBe(true);
    expect(ec1.liveLocalLfm3Run.passed).toBe(true);
    expect(ec1.liveLocalLfm3Run.ctxSize).toBe(8192);
    expect(ec1.liveLocalLfm3Run.cloudNetworkCallsBlocked).toBe(0);
    expect(ec1.liveLocalLfm3Run.loopbackCallsObserved).toBeGreaterThanOrEqual(1);
    expect(ec1.passed).toBe(true);
  }, 120_000);

  it("EC2: Interactive User Session Logon Task Scheduler XML, Session-0 rejections, and signing dry-run pass", async () => {
    const ec2 = await runEc2TaskSchedulerAndSigning();

    expect(ec2.generatedXml.valid).toBe(true);
    expect(ec2.generatedXml.session0Safe).toBe(true);
    expect(ec2.generatedXml.logonTrigger).toBe(true);
    expect(ec2.generatedXml.interactiveTokenOnly).toBe(true);
    expect(ec2.generatedXml.runLevelLeastPrivilege).toBe(true);
    expect(ec2.generatedXml.utf16LeBomValid).toBe(true);
    expect(ec2.generatedXml.multipleInstancesIgnoreNew).toBe(true);
    expect(ec2.generatedXml.executionTimeLimitPt0s).toBe(true);

    expect(ec2.tamperedRejections.length).toBeGreaterThanOrEqual(9);
    for (const rejection of ec2.tamperedRejections) {
      expect(rejection.rejected, `Expected rejection for ${rejection.name}`).toBe(true);
      expect(rejection.errorCount).toBeGreaterThan(0);
    }

    expect(ec2.signArtifactsDryRun.exitCode).toBe(0);
    expect(ec2.signArtifactsDryRun.coversAllFiveTargets).toBe(true);
    expect(ec2.installerHooksDryRun.postInstallExitCode).toBe(0);
    expect(ec2.installerHooksDryRun.postInstallUsedCoreCli).toBe(true);
    expect(ec2.installerHooksDryRun.preUninstallExitCode).toBe(0);
    expect(ec2.passed).toBe(true);
  }, 60_000);

  it("EC3: Live Kill Switch leaves 0 orphans on BOTH graceful stop-event shutdown and 2s hard-kill fallback", async () => {
    const ec3 = await runEc3KillSwitchZeroOrphans();
    for (const pid of [
      ec3.pathAGracefulStopEvent.corePid,
      ec3.pathAGracefulStopEvent.nativeHostPid,
      ec3.pathAGracefulStopEvent.workerChildPid,
      ec3.pathBTwoSecondHardKillFallback.corePid,
      ec3.pathBTwoSecondHardKillFallback.nativeHostPid,
      ec3.pathBTwoSecondHardKillFallback.workerChildPid,
    ]) {
      if (pid > 0) trackedSpawnedPids.add(pid);
    }

    expect(ec3.pathAGracefulStopEvent.stopEventDaclOk).toBe(true);
    expect(ec3.pathAGracefulStopEvent.nativeHostPipeDaclOk).toBe(true);
    expect(ec3.pathAGracefulStopEvent.gracefulExited).toBe(true);
    expect(ec3.pathAGracefulStopEvent.hardKilled).toBe(false);
    expect(ec3.pathAGracefulStopEvent.orphanCount).toBe(0);
    expect(ec3.pathAGracefulStopEvent.survivingPids).toEqual([]);
    expect(ec3.pathAGracefulStopEvent.passed).toBe(true);

    expect(ec3.pathBTwoSecondHardKillFallback.stopEventDaclOk).toBe(true);
    expect(ec3.pathBTwoSecondHardKillFallback.nativeHostPipeDaclOk).toBe(true);
    expect(ec3.pathBTwoSecondHardKillFallback.gracefulExited).toBe(false);
    expect(ec3.pathBTwoSecondHardKillFallback.hardKilled).toBe(true);
    expect(ec3.pathBTwoSecondHardKillFallback.orphanCount).toBe(0);
    expect(ec3.pathBTwoSecondHardKillFallback.survivingPids).toEqual([]);
    expect(ec3.pathBTwoSecondHardKillFallback.passed).toBe(true);

    expect(ec3.passed).toBe(true);
  }, 60_000);

  it("EC4: Offline Telegram remote & Vault redaction enforces all §1.1/§2.3/§5.1-5.5 invariants with 0 secret leaks", async () => {
    const ec4 = await runEc4TelegramRemoteAndRedaction();

    expect(ec4.botTokenVaultOnly).toBe(true);
    expect(ec4.botTokenPlaintextLeaksOnDisk).toBe(0);
    expect(ec4.privacyNoticeDisplayed).toBe(true);
    expect(ec4.qrSvgAndAsciiGenerated).toBe(true);
    expect(ec4.unpairedUserRejected).toBe(true);
    expect(ec4.pairingSucceededOnceAndRejectedReplay).toBe(true);
    expect(ec4.t2ApprovalButtonPassed).toBe(true);
    expect(ec4.t2InvalidVerbRejectedWithoutConsuming).toBe(true);
    expect(ec4.t3VoiceOnlyRefused).toBe(true);
    expect(ec4.t3TextApproveRefused).toBe(true);
    expect(ec4.t3NegativeReplyRejectedWithoutCommandLeak).toBe(true);
    expect(ec4.t3FreshButtonConfirmed).toBe(true);
    expect(ec4.unredactedScreenshotFailClosed).toBe(true);
    expect(ec4.numberedMarkRedactionBoxAllBlackPixels).toBe(true);
    expect(ec4.numberedMarkOverlayPixelsDrawn).toBeGreaterThan(0);
    expect(ec4.numberedMarkRepliesMatched).toBe(true);
    expect(ec4.screenshotsOffTextOnlyFallback).toBe(true);
    expect(ec4.lockedPcDesktopRefusedExactCopy).toBe(true);
    expect(ec4.lockedPcAllowedCategories).toEqual(
      expect.arrayContaining(["browser", "mcp", "file", "shell"]),
    );
    expect(ec4.captchaHandoverExactCopyAndResume).toBe(true);
    expect(ec4.stopCommandTriggeredKillSwitch).toBe(true);
    expect(ec4.canarySecretLeaksAcrossAllSurfaces).toBe(0);
    expect(ec4.botTokenLeaksAcrossAllSurfaces).toBe(0);
    expect(ec4.passed).toBe(true);
  }, 45_000);

  it("Hygiene & Report Consistency: real %APPDATA%\\Karta untouched, 0 spawned orphans/tasks, and JSON/MD reports match when generated", () => {
    const appDataAfter = snapshotDirState(getRealAppDataKartaPath());
    expect(appDataAfter.exists).toBe(appDataBeforeSuite.exists);
    expect(appDataAfter.signature).toBe(appDataBeforeSuite.signature);
    for (const pid of trackedSpawnedPids) {
      expect(isPidAlive(pid), `Spawned PID ${pid} still alive`).toBe(false);
    }
    expect(listKartaScheduledTasks("Karta")).toEqual([]);

    if (!fs.existsSync(REPORT_JSON_PATH) || !fs.existsSync(REPORT_MD_PATH)) {
      return;
    }

    const report = JSON.parse(
      fs.readFileSync(REPORT_JSON_PATH, "utf8"),
    ) as Week1011EvalReport;
    const md = fs.readFileSync(REPORT_MD_PATH, "utf8");
    expect(md).toBe(renderWeek1011MarkdownReport(report));
    expect(report.exitCriteriaVerdicts.ec1FreshLiteZeroKeyPortable).toBe(true);
    expect(report.exitCriteriaVerdicts.ec2InteractiveLogonSession).toBe(true);
    expect(report.exitCriteriaVerdicts.ec3KillSwitchZeroOrphans).toBe(true);
    expect(report.exitCriteriaVerdicts.ec4TelegramRemoteAndRedaction).toBe(true);
    expect(report.exitCriteriaVerdicts.ec5WorkspaceRegressionAndHygiene).toBe(true);
    expect(report.exitCriteriaVerdicts.allPassed).toBe(true);
  });
});
