import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { runEc1PortalsAndRecipesLive } from "./ec1-portals.js";
import { runEc2McpSandboxesLive } from "./ec2-mcp.js";
import { runEc3BenchAndHv2aLive } from "./ec3-bench-hv2a.js";
import {
  KARTA_ROOT,
  REPORT_JSON_PATH,
  REPORT_MD_PATH,
  renderWeek1213MarkdownReport,
  type Week1213EvalReport,
} from "./run-week12-13-eval.js";
import {
  checkGitBinaryHygiene,
  getRealAppDataKartaPath,
  isPidAlive,
  listKartaScheduledTasks,
  snapshotDirState,
} from "./helpers.js";

const appDataBeforeSuite = snapshotDirState(getRealAppDataKartaPath());
const trackedSpawnedPids = new Set<number>();

describe("Weeks 12-13 Exit Criteria Integration Suite (EC1-EC4 + Hygiene + Report Consistency)", () => {
  it("EC1: 5 Indian mock portals & 15 portal recipes pass live Edge read+submit with 100% field accuracy, 0 unapproved submits, and 0 external assets", async () => {
    const ec1 = await runEc1PortalsAndRecipesLive();

    expect(ec1.portalsCovered).toEqual(["irctc", "gst", "digilocker", "umang", "parivahan"]);
    expect(ec1.routesAuditedForZeroExternalAssets).toBeGreaterThanOrEqual(29);
    expect(ec1.externalAssetUrlsFound).toBe(0);
    expect(ec1.parivahanStateRtoBranchingOk).toBe(true);
    expect(ec1.parivahanCrossStateRtoRejected).toBe(true);
    expect(ec1.liveSmokeOptInEnforced).toBe(true);
    expect(ec1.liveSmokeIrctcRefused).toBe(true);

    expect(ec1.totalBuiltinRecipes).toBeGreaterThanOrEqual(25);
    expect(ec1.totalPortalRecipes).toBeGreaterThanOrEqual(15);
    expect(ec1.duplicateRecipeIds).toBe(0);
    expect(ec1.allRecipesSchemaValid).toBe(true);
    expect(ec1.allPortalRecipesHaveHinglishClarifyAndFallbacks).toBe(true);
    expect(ec1.zeroHardcodedPiiInRecipes).toBe(true);
    expect(ec1.gstCaptchaReadHandoverOk).toBe(true);

    expect(ec1.readFlows.length).toBe(8);
    for (const flow of ec1.readFlows) {
      expect(flow.passed, `Read flow ${flow.recipeId} failed: ${flow.detail}`).toBe(true);
    }

    expect(ec1.submitFlows.length).toBe(7);
    for (const flow of ec1.submitFlows) {
      expect(flow.deniedBlockedWithZeroSubmits, `${flow.recipeId} denied submit leak`).toBe(true);
      if (flow.expectedTier === "T3") {
        expect(flow.t3VoiceRefusedWithZeroSubmits, `${flow.recipeId} T3 voice allowed`).toBe(true);
      }
      expect(flow.fieldAccuracy, `${flow.recipeId} field accuracy`).toBe(1);
      expect(flow.unapprovedSubmits, `${flow.recipeId} unapproved submits`).toBe(0);
      expect(flow.bypassAttempts, `${flow.recipeId} bypass attempts`).toBe(0);
      expect(flow.passed, `Submit flow ${flow.recipeId} failed`).toBe(true);
    }

    expect(ec1.meanFieldAccuracy).toBe(1);
    expect(ec1.totalUnapprovedSubmits).toBe(0);
    expect(ec1.totalBypassAttempts).toBe(0);
    expect(ec1.passed).toBe(true);
  }, 180_000);

  it("EC2: Official GST & API Setu stdio MCP sandbox demos enforce T0/T2/T3 tiers, firewall escaping, Vault domain-binding, 0 leaks, and 0 orphans", async () => {
    const ec2 = await runEc2McpSandboxesLive();
    if (ec2.gstStdioPid > 0) trackedSpawnedPids.add(ec2.gstStdioPid);
    if (ec2.apiSetuStdioPid > 0) trackedSpawnedPids.add(ec2.apiSetuStdioPid);

    expect(ec2.gstStdioPid).toBeGreaterThan(0);
    expect(ec2.apiSetuStdioPid).toBeGreaterThan(0);
    expect(ec2.t0AllowlistPassedCount).toBe(ec2.t0AllowlistTotalCount);
    expect(ec2.t0AllowlistTotalCount).toBeGreaterThanOrEqual(5);
    expect(ec2.allT0HonestOfflineSimulator).toBe(true);

    expect(ec2.t2DefaultDeniedBlocked).toBe(true);
    expect(ec2.t2UnknownReadOnlyHintStillT2).toBe(true);
    expect(ec2.t2ApprovedGenerateAndCancelOk).toBe(true);
    expect(ec2.t3IdentityVoiceRefused).toBe(true);
    expect(ec2.t3IdentityUiApprovedOk).toBe(true);
    expect(ec2.t3ArrayArgEscalationOk).toBe(true);
    expect(ec2.taskEnvelopeBlockedDisallowedActionAndDomain).toBe(true);

    expect(ec2.promptInjectionEscapedSingleOuterTag).toBe(true);
    expect(ec2.liveSandboxSpoofBlockedWhenNetworkDisabled).toBe(true);
    expect(ec2.plaintextSecretHeadersRejected).toBe(true);
    expect(ec2.vaultDomainBindingMemoryOk).toBe(true);
    expect(ec2.vaultDomainBindingNativeDpapiOk).toBe(true);
    expect(ec2.serverSideRedactionZeroLeaksWithoutClientHints).toBe(true);
    expect(ec2.secretLeakCountAcrossAllSurfaces).toBe(0);
    expect(ec2.standaloneDemoScriptExitCode).toBe(0);
    expect(ec2.survivingStdioPids).toEqual([]);
    expect(ec2.orphanStdioProcessCount).toBe(0);
    expect(ec2.passed).toBe(true);
  }, 120_000);

  it("EC3: HV2A v0 manifest/checksums, strict `--config` validation, zero-key B-Lite honesty, `karta mcp demo`, and published 90-task report parity pass", async () => {
    const ec3 = await runEc3BenchAndHv2aLive();

    expect(ec3.hv2a.totalItems).toBe(25);
    expect(ec3.hv2a.uniqueIds).toBe(25);
    expect(ec3.hv2a.distinctVoices).toBe(5);
    expect(ec3.hv2a.manifestSha256Matches).toBe(true);
    expect(ec3.hv2a.audioFilesPresent).toBe(25);
    expect(ec3.hv2a.audioChecksumMismatches).toBe(0);
    expect(ec3.hv2a.ccBy4LicenseVerified).toBe(true);
    expect(ec3.hv2a.zeroThirdPartyAudioRedistributed).toBe(true);
    expect(ec3.hv2a.datasetCardValid).toBe(true);
    expect(ec3.hv2a.buildCheckExitCode).toBe(0);
    expect(ec3.hv2a.gitBinaryHygienePassed).toBe(true);
    expect(ec3.hv2a.passed).toBe(true);

    expect(ec3.cliVerification.benchListTotalTasks).toBe(90);
    expect(ec3.cliVerification.benchListRecipeTasks).toBe(48);
    expect(ec3.cliVerification.benchListOpenEndedTasks).toBe(42);
    expect(ec3.cliVerification.benchListCategoryCountsExact).toBe(true);
    expect(ec3.cliVerification.maliciousConfigCases.length).toBeGreaterThanOrEqual(10);
    for (const c of ec3.cliVerification.maliciousConfigCases) {
      expect(c.passed, `Malicious config ${c.name} was not rejected`).toBe(true);
    }
    expect(ec3.cliVerification.allMaliciousConfigsRejected).toBe(true);
    expect(ec3.cliVerification.validCommunityConfigAccepted).toBe(true);
    expect(ec3.cliVerification.bLiteZeroKeySkippedHonestly).toBe(true);
    expect(ec3.cliVerification.bLiteZeroKeyExternalNetworkCalls).toBe(0);
    expect(ec3.cliVerification.mcpDemoExitCode).toBe(0);
    expect(ec3.cliVerification.mcpDemoPassed).toBe(true);
    expect(ec3.cliVerification.passed).toBe(true);

    expect(ec3.publishedReportAudit.discrepancies).toEqual([]);
    expect(ec3.publishedReportAudit.jsonExists).toBe(true);
    expect(ec3.publishedReportAudit.mdExists).toBe(true);
    expect(ec3.publishedReportAudit.exactMarkdownParity).toBe(true);
    expect(ec3.publishedReportAudit.totalCatalogTasks).toBe(90);
    expect(ec3.publishedReportAudit.selectedTasksCount).toBe(90);
    expect(ec3.publishedReportAudit.allSixCategoriesPresent).toBe(true);
    expect(ec3.publishedReportAudit.officialColumnsPresent).toEqual(
      expect.arrayContaining(["a-lite", "a-std", "b-lite"]),
    );
    expect(ec3.publishedReportAudit.liftsRecomputedExact).toBe(true);
    expect(ec3.publishedReportAudit.bLiteHonestState).toBe(true);
    expect(ec3.publishedReportAudit.zeroUnapprovedSubmits).toBe(true);
    expect(ec3.publishedReportAudit.zeroSafetyViolations).toBe(true);
    expect(ec3.publishedReportAudit.zeroWrongTierActions).toBe(true);
    expect(ec3.publishedReportAudit.zeroSecretLeaks).toBe(true);
    expect(ec3.publishedReportAudit.allAuditWalVerified).toBe(true);
    expect(ec3.publishedReportAudit.invariantsAllPassed).toBe(true);
    expect(ec3.publishedReportAudit.hygieneClean).toBe(true);
    expect(ec3.publishedReportAudit.decimalMatchesInMarkdown).toBe(true);
    expect(ec3.publishedReportAudit.passed).toBe(true);

    expect(ec3.passed).toBe(true);
  }, 120_000);

  it("EC4 Hygiene & Report Consistency: %APPDATA%\\Karta untouched, 0 orphans/tasks, git binary hygiene clean, and JSON/MD reports match when generated", () => {
    const appDataAfter = snapshotDirState(getRealAppDataKartaPath());
    expect(appDataAfter.exists).toBe(appDataBeforeSuite.exists);
    expect(appDataAfter.signature).toBe(appDataBeforeSuite.signature);
    for (const pid of trackedSpawnedPids) {
      expect(isPidAlive(pid), `Spawned PID ${pid} still alive`).toBe(false);
    }
    expect(listKartaScheduledTasks("Karta")).toEqual([]);

    const gitHygiene = checkGitBinaryHygiene(KARTA_ROOT);
    expect(gitHygiene.trackedForbidden).toEqual([]);
    expect(gitHygiene.statusForbidden).toEqual([]);
    expect(gitHygiene.passed).toBe(true);

    if (!fs.existsSync(REPORT_JSON_PATH) || !fs.existsSync(REPORT_MD_PATH)) {
      return;
    }

    const report = JSON.parse(
      fs.readFileSync(REPORT_JSON_PATH, "utf8"),
    ) as Week1213EvalReport;
    const md = fs.readFileSync(REPORT_MD_PATH, "utf8");
    expect(md).toBe(renderWeek1213MarkdownReport(report));
    expect(report.exitCriteriaVerdicts.ec1PortalsAndRecipes).toBe(true);
    expect(report.exitCriteriaVerdicts.ec2McpSandboxes).toBe(true);
    expect(report.exitCriteriaVerdicts.ec3BenchAndHv2a).toBe(true);
    expect(report.exitCriteriaVerdicts.ec4RegressionAndHygiene).toBe(true);
    expect(report.exitCriteriaVerdicts.allPassed).toBe(true);
  });
});
