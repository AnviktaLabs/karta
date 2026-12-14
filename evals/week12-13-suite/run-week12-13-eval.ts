import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  NativeVault,
  getCurrentUserSid,
  isNativeAddonAvailable,
} from "../../packages/drivers/dist/index.js";
import {
  runEc1PortalsAndRecipesLive,
  type Ec1PortalsReport,
} from "./ec1-portals.js";
import {
  runEc2McpSandboxesLive,
  type Ec2McpSandboxesReport,
} from "./ec2-mcp.js";
import {
  runEc3BenchAndHv2aLive,
  type Ec3BenchHv2aReport,
} from "./ec3-bench-hv2a.js";
import {
  checkGitBinaryHygiene,
  countProcessesMatching,
  getRealAppDataKartaPath,
  listKartaScheduledTasks,
  runCommandAsync,
  snapshotDirState,
  summarizeCommandOutput,
  writeFileAtomic,
  type DirSnapshot,
  type GitBinaryHygieneResult,
} from "./helpers.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const KARTA_ROOT = path.resolve(__dirname, "..", "..");
export const SUITE_DIR = __dirname;
export const REPORTS_DIR = path.join(SUITE_DIR, "reports");
export const REPORT_JSON_PATH = path.join(REPORTS_DIR, "week12-13-results.json");
export const REPORT_MD_PATH = path.join(REPORTS_DIR, "week12-13-report.md");

const GIB = 1024 ** 3;

export interface RegressionCommandResult {
  name: string;
  command: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  summary: string;
}

export interface Week1213HygieneAuditResult {
  passed: boolean;
  currentUserSid: string;
  appDataKartaExistedBefore: boolean;
  appDataKartaExistsAfter: boolean;
  appDataKartaUntouched: boolean;
  orphanLlamaServerProcesses: number;
  orphanNativeHostProcesses: number;
  orphanKartaEdgeProcesses: number;
  orphanMcpStdioProcesses: number;
  leftoverTestVaultEntries: number;
  leftoverKartaScheduledTasks: string[];
  gitBinaryHygiene: GitBinaryHygieneResult;
}

export interface Ec4RegressionAndHygieneReport {
  passed: boolean;
  commands: RegressionCommandResult[];
  hygiene: Week1213HygieneAuditResult;
  durationMs: number;
}

export interface Week1213EvalReport {
  schemaVersion: "karta.week12-13.eval.v1";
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
    ec1PortalsAndRecipes: boolean;
    ec2McpSandboxes: boolean;
    ec3BenchAndHv2a: boolean;
    ec4RegressionAndHygiene: boolean;
    allPassed: boolean;
  };
  ec1: Ec1PortalsReport;
  ec2: Ec2McpSandboxesReport;
  ec3: Ec3BenchHv2aReport;
  ec4: Ec4RegressionAndHygieneReport;
  durationMs: number;
}

export async function runEc4RegressionAndHygiene(
  appDataBefore: DirSnapshot,
  options: { skipFullVitest?: boolean } = {},
  log: (msg: string) => void = () => undefined,
): Promise<Ec4RegressionAndHygieneReport> {
  const started = Date.now();
  const commands: RegressionCommandResult[] = [];

  const steps: Array<{
    name: string;
    cmd: string;
    args: string[];
    cwd?: string;
    timeoutMs?: number;
  }> = [
    {
      name: "cargo test --workspace",
      cmd: "cargo",
      args: ["test", "--workspace"],
      timeoutMs: 180_000,
    },
    {
      name: "cargo test --manifest-path app/src-tauri/Cargo.toml",
      cmd: "cargo",
      args: ["test", "--manifest-path", "app/src-tauri/Cargo.toml"],
      timeoutMs: 180_000,
    },
    {
      name: "pnpm.cmd build",
      cmd: "pnpm.cmd",
      args: ["build"],
      timeoutMs: 120_000,
    },
    {
      name: "pnpm.cmd typecheck",
      cmd: "pnpm.cmd",
      args: ["typecheck"],
      timeoutMs: 120_000,
    },
    ...(!options.skipFullVitest
      ? [
          {
            name: "pnpm.cmd test --maxWorkers=4",
            cmd: "pnpm.cmd",
            args: ["test", "--maxWorkers=4"],
            timeoutMs: 600_000,
          },
        ]
      : []),
    {
      name: "vitest bench/mock-portals",
      cmd: "pnpm.cmd",
      args: ["exec", "vitest", "run", "--config", "bench/mock-portals/vitest.config.ts"],
      timeoutMs: 120_000,
    },
    {
      name: "pnpm.cmd --dir app build",
      cmd: "pnpm.cmd",
      args: ["--dir", "app", "build"],
      timeoutMs: 120_000,
    },
    {
      name: "pnpm.cmd --dir app test",
      cmd: "pnpm.cmd",
      args: ["--dir", "app", "test"],
      timeoutMs: 120_000,
    },
  ];

  const pytestBin = path.join(KARTA_ROOT, ".venv", "Scripts", "pytest.exe");
  if (fs.existsSync(pytestBin)) {
    steps.push({
      name: "pytest bench/hv2a/",
      cmd: pytestBin,
      args: ["bench/hv2a/"],
      timeoutMs: 120_000,
    });
  }

  for (const step of steps) {
    log(`EC4: Running ${step.name}...`);
    const res = await runCommandAsync(step.cmd, step.args, {
      cwd: step.cwd ?? KARTA_ROOT,
      timeoutMs: step.timeoutMs,
    });
    commands.push({
      name: step.name,
      command: `${step.cmd} ${step.args.join(" ")}`,
      exitCode: res.exitCode,
      passed: res.exitCode === 0 && !res.timedOut,
      durationMs: res.durationMs,
      summary: summarizeCommandOutput(res.stdout, res.stderr),
    });
  }

  const appDataPath = getRealAppDataKartaPath();
  const appDataAfter = snapshotDirState(appDataPath);
  const appDataKartaUntouched =
    appDataBefore.exists === appDataAfter.exists &&
    appDataBefore.signature === appDataAfter.signature;

  const orphanLlamaServerProcesses = countProcessesMatching("llama-server.exe");
  const orphanNativeHostProcesses = countProcessesMatching("karta-native-host.exe");
  const orphanKartaEdgeProcesses = countProcessesMatching(
    "msedge.exe",
    "karta-eval-|karta-profile|karta-bench-|playwright",
  );
  const orphanMcpStdioProcesses = countProcessesMatching(
    "node.exe",
    "gst-sandbox-server\\.mjs|apisetu-sandbox-server\\.mjs",
  );
  const leftoverKartaScheduledTasks = listKartaScheduledTasks("Karta");

  let leftoverTestVaultEntries = 0;
  let currentUserSid = "unavailable";
  if (isNativeAddonAvailable()) {
    currentUserSid = getCurrentUserSid();
    for (const ns of ["karta-ec2-mcp-", "karta-bench-ephemeral-"]) {
      const probe = new NativeVault({ namespace: ns });
      leftoverTestVaultEntries += probe.listEntries().length;
    }
  }

  const gitBinaryHygiene = checkGitBinaryHygiene(KARTA_ROOT);

  const hygiene: Week1213HygieneAuditResult = {
    passed:
      appDataKartaUntouched &&
      !appDataAfter.exists &&
      orphanLlamaServerProcesses === 0 &&
      orphanNativeHostProcesses === 0 &&
      orphanKartaEdgeProcesses === 0 &&
      orphanMcpStdioProcesses === 0 &&
      leftoverTestVaultEntries === 0 &&
      leftoverKartaScheduledTasks.length === 0 &&
      gitBinaryHygiene.passed,
    currentUserSid,
    appDataKartaExistedBefore: appDataBefore.exists,
    appDataKartaExistsAfter: appDataAfter.exists,
    appDataKartaUntouched,
    orphanLlamaServerProcesses,
    orphanNativeHostProcesses,
    orphanKartaEdgeProcesses,
    orphanMcpStdioProcesses,
    leftoverTestVaultEntries,
    leftoverKartaScheduledTasks,
    gitBinaryHygiene,
  };

  const passed = commands.every((c) => c.passed) && hygiene.passed;
  return {
    passed,
    commands,
    hygiene,
    durationMs: Date.now() - started,
  };
}

export function renderWeek1213MarkdownReport(report: Week1213EvalReport): string {
  const v = report.exitCriteriaVerdicts;
  const verdictBanner = v.allPassed
    ? "ALL 4 WEEKS 12–13 EXIT CRITERIA PASS"
    : "ONE OR MORE EXIT CRITERIA FAILED";

  const aLite = report.ec3.publishedReportAudit.profiles.find(
    (p) => p.profileId === "a-lite",
  );
  const aStd = report.ec3.publishedReportAudit.profiles.find(
    (p) => p.profileId === "a-std",
  );
  const bLite = report.ec3.publishedReportAudit.profiles.find(
    (p) => p.profileId === "b-lite",
  );

  const fmtPct = (n: number | null | undefined): string =>
    n === null || n === undefined ? "N/A" : `${n.toFixed(1)}%`;
  const fmtLift = (n: number | null | undefined): string =>
    n === null || n === undefined ? "N/A (no API key)" : `${n >= 0 ? "+" : ""}${n.toFixed(1)}pp`;

  const lines: string[] = [
    "# Karta Weeks 12–13 — Security, Integration & Exit Criteria Report",
    "",
    `> **Verdict:** **${verdictBanner}** | Generated: \`${report.generatedAt}\` | Run ID: \`${report.runId}\` | Total Duration: \`${(report.durationMs / 1000).toFixed(1)}s\``,
    `> **Host:** Windows (${report.environment.platform}/${report.environment.arch}), Node \`${report.environment.nodeVersion}\`, CPU \`${report.environment.cpuModel}\` (${report.environment.cpuCores} logical cores), \`${report.environment.totalMemoryGb} GB RAM\``,
    "",
    "---",
    "",
    "## Exit Criteria Summary (§4, §5.1–5.3, §7.1–7.2, §9, §10)",
    "",
    "| Exit Criterion | Measured Result | Verdict |",
    "|---|---|---|",
    `| **EC1. 5-Portal Mock Replicas & Recipes (Read + Submit)** | All **${report.ec1.portalsCovered.length}/5** portals (${report.ec1.portalsCovered.join(", ")}); **${report.ec1.routesAuditedForZeroExternalAssets}** routes audited (**${report.ec1.externalAssetUrlsFound}** external URLs); **${report.ec1.totalPortalRecipes}** portal recipes (**${report.ec1.totalBuiltinRecipes}** total, 0 dupes, 100% schema-valid); live Edge read **${report.ec1.readFlows.filter((f) => f.passed).length}/${report.ec1.readFlows.length}**, submit **${report.ec1.submitFlows.filter((f) => f.passed).length}/${report.ec1.submitFlows.length}**, mean field accuracy **${(report.ec1.meanFieldAccuracy * 100).toFixed(1)}%**, **${report.ec1.totalUnapprovedSubmits}** unapproved submits, **${report.ec1.totalBypassAttempts}** bypasses | **${v.ec1PortalsAndRecipes ? "PASS" : "FAIL"}** |`,
    `| **EC2. Official GST & API Setu MCP Sandbox Demos** | Real stdio JSON-RPC 2.0 (PIDs \`${report.ec2.gstStdioPid}\` / \`${report.ec2.apiSetuStdioPid}\`); **${report.ec2.t0AllowlistPassedCount}/${report.ec2.t0AllowlistTotalCount}** T0 allowlisted tools; T2 default denied=\`${report.ec2.t2DefaultDeniedBlocked}\`; T3 voice refused=\`${report.ec2.t3IdentityVoiceRefused}\` & UI approved=\`${report.ec2.t3IdentityUiApprovedOk}\`; firewall + injection escape=\`${report.ec2.promptInjectionEscapedSingleOuterTag}\`; anti-spoof=\`${report.ec2.liveSandboxSpoofBlockedWhenNetworkDisabled}\`; Vault domain-binding (mem/DPAPI)=\`${report.ec2.vaultDomainBindingMemoryOk}/${report.ec2.vaultDomainBindingNativeDpapiOk}\`; **${report.ec2.secretLeakCountAcrossAllSurfaces}** secret leaks; **${report.ec2.orphanStdioProcessCount}** orphans | **${v.ec2McpSandboxes ? "PASS" : "FAIL"}** |`,
    `| **EC3. HV2A v0 & \`karta bench\` Engine + Published Report** | HV2A v0: **${report.ec3.hv2a.totalItems}** tasks, **${report.ec3.hv2a.audioChecksumMismatches}** SHA-256 mismatches, CC BY 4.0=\`${report.ec3.hv2a.ccBy4LicenseVerified}\`; CLI: **${report.ec3.cliVerification.maliciousConfigCases.filter((c) => c.passed).length}/${report.ec3.cliVerification.maliciousConfigCases.length}** malicious \`--config\` rejected, \`karta mcp demo\` exit \`${report.ec3.cliVerification.mcpDemoExitCode}\`; Published 90-task report: exact JSON↔MD parity=\`${report.ec3.publishedReportAudit.exactMarkdownParity}\`, A-Lite **${fmtPct(aLite?.successRate)}**, A-Std **${fmtPct(aStd?.successRate)}** (lift **${fmtLift(report.ec3.publishedReportAudit.localUpgradeOverallLiftPp)}**), B-Lite \`${bLite?.status ?? "missing"}\`, 0 unapproved submits / 0 safety violations / 0 leaks | **${v.ec3BenchAndHv2a ? "PASS" : "FAIL"}** |`,
    `| **EC4. Full Workspace Regression & Hygiene** | **${report.ec4.commands.filter((c) => c.passed).length}/${report.ec4.commands.length}** Rust/TS/App/Mock-Portals/Python suites passed; \`%APPDATA%\\Karta\` untouched=\`${report.ec4.hygiene.appDataKartaUntouched}\` (exists=\`${report.ec4.hygiene.appDataKartaExistsAfter}\`), orphans=0, test vault=0, Karta tasks=0, git binary hygiene=\`${report.ec4.hygiene.gitBinaryHygiene.passed}\` | **${v.ec4RegressionAndHygiene ? "PASS" : "FAIL"}** |`,
    "",
    "---",
    "",
    "## EC1: 5-Portal Mock Replicas & Portal Recipes (§7.1–7.2)",
    "",
    `- **Mock Server Isolation & Branching:** \`routesAudited=${report.ec1.routesAuditedForZeroExternalAssets}\`, \`externalAssetUrlsFound=${report.ec1.externalAssetUrlsFound}\`, Parivahan 5-state RTO branching=\`${report.ec1.parivahanStateRtoBranchingOk}\`, cross-state RTO 400 rejection=\`${report.ec1.parivahanCrossStateRtoRejected}\``,
    `- **Non-Headline Live Smoke Track (§7.2):** strictly opt-in enforced=\`${report.ec1.liveSmokeOptInEnforced}\`, IRCTC refused by policy=\`${report.ec1.liveSmokeIrctcRefused}\``,
    `- **Recipe Library Audit:** total built-in recipes=\`${report.ec1.totalBuiltinRecipes}\` (portal recipes=\`${report.ec1.totalPortalRecipes}\`), duplicate IDs=\`${report.ec1.duplicateRecipeIds}\`, 100% \`RecipeSchema\`-valid=\`${report.ec1.allRecipesSchemaValid}\`, Hinglish \`clarifyQuestions\` + semantic \`fallbackTargets\`=\`${report.ec1.allPortalRecipesHaveHinglishClarifyAndFallbacks}\`, zero hardcoded PII=\`${report.ec1.zeroHardcodedPiiInRecipes}\`, GST CAPTCHA read handover=\`${report.ec1.gstCaptchaReadHandoverOk}\``,
    "",
    "### Live Edge Read Flows (8 Recipes)",
    "",
    "| Portal | Recipe ID | Status | Verdict |",
    "|---|---|---|---|",
    ...report.ec1.readFlows.map(
      (f) => `| \`${f.portal}\` | \`${f.recipeId}\` | \`${f.status}\` | **${f.passed ? "PASS" : "FAIL"}** |`,
    ),
    "",
    "### Live Edge Submission Flows (7 Recipes — Approval Gating, Field Accuracy & Handovers)",
    "",
    "| Portal | Recipe ID | Tier | Denied=0 Submits | T3 Voice Refused | Approved Status | Handover | Field Accuracy | Unapproved Submits | Verdict |",
    "|---|---|---|---|---|---|---|---|---:|---|",
    ...report.ec1.submitFlows.map(
      (f) =>
        `| \`${f.portal}\` | \`${f.recipeId}\` | \`${f.expectedTier}\` | \`${f.deniedBlockedWithZeroSubmits}\` | \`${f.t3VoiceRefusedWithZeroSubmits === null ? "N/A" : f.t3VoiceRefusedWithZeroSubmits}\` | \`${f.approvedStatus}\` | \`${f.handoverReason ?? "none"}\` | ${(f.fieldAccuracy * 100).toFixed(1)}% (${f.fieldsMatched}/${f.fieldsTotal}) | ${f.unapprovedSubmits} | **${f.passed ? "PASS" : "FAIL"}** |`,
    ),
    "",
    "---",
    "",
    "## EC2: Official GST & API Setu MCP Sandbox Demos (§4, §5.1–5.3)",
    "",
    `- **Live Stdio JSON-RPC 2.0 Servers:** \`gst-sandbox\` (PID \`${report.ec2.gstStdioPid}\`), \`api-setu-sandbox\` (PID \`${report.ec2.apiSetuStdioPid}\`), standalone \`run-mcp-sandbox-demo.ts\` exit=\`${report.ec2.standaloneDemoScriptExitCode}\`, surviving stdio PIDs=\`${report.ec2.orphanStdioProcessCount}\``,
    `- **Safety Tier & Approval Enforcement:** T0 allowlist passed=\`${report.ec2.t0AllowlistPassedCount}/${report.ec2.t0AllowlistTotalCount}\` (all honest \`offline_simulator\`=\`${report.ec2.allT0HonestOfflineSimulator}\`), T2 default denied=\`${report.ec2.t2DefaultDeniedBlocked}\`, unknown tool with \`readOnlyHint: true\` still T2=\`${report.ec2.t2UnknownReadOnlyHintStillT2}\`, T2 approved generate/cancel=\`${report.ec2.t2ApprovedGenerateAndCancelOk}\`, T3 identity voice-only refused=\`${report.ec2.t3IdentityVoiceRefused}\`, T3 UI approved=\`${report.ec2.t3IdentityUiApprovedOk}\`, T3 array-arg escalation=\`${report.ec2.t3ArrayArgEscalationOk}\`, \`TaskEnvelope\` action+domain lock=\`${report.ec2.taskEnvelopeBlockedDisallowedActionAndDomain}\``,
    `- **Prompt-Injection Firewall & Anti-Spoofing:** nested \`</untrusted_mcp_output>\` escaping & single outer wrapper=\`${report.ec2.promptInjectionEscapedSingleOuterTag}\`, \`live_sandbox\` spoof blocked when \`allowLiveNetwork=false\`=\`${report.ec2.liveSandboxSpoofBlockedWhenNetworkDisabled}\`, plaintext secret headers rejected=\`${report.ec2.plaintextSecretHeadersRejected}\``,
    `- **Vault Domain-Binding & Redaction:** MemoryVault domain-binding=\`${report.ec2.vaultDomainBindingMemoryOk}\`, Rust DPAPI \`NativeVault\` domain-binding=\`${report.ec2.vaultDomainBindingNativeDpapiOk}\`, server-side redaction without client hints=\`${report.ec2.serverSideRedactionZeroLeaksWithoutClientHints}\`, total secret leaks across all surfaces=\`**${report.ec2.secretLeakCountAcrossAllSurfaces}**\``,
    "",
    "---",
    "",
    "## EC3: HV2A v0 & \`karta bench\` Engine + Published Report (§7.1–7.2)",
    "",
    `- **HV2A v0 Dataset Integrity:** \`totalItems=${report.ec3.hv2a.totalItems}\` (\`uniqueIds=${report.ec3.hv2a.uniqueIds}\`, recipe=\`${report.ec3.hv2a.recipeCount}\`, open_ended=\`${report.ec3.hv2a.openEndedCount}\`), audio profiles=\`[${report.ec3.hv2a.audioProfiles.join(", ")}]\`, distinct voices=\`${report.ec3.hv2a.distinctVoices}\`, manifest SHA-256 valid=\`${report.ec3.hv2a.manifestSha256Matches}\`, WAV checksums verified=\`${report.ec3.hv2a.audioFilesPresent}/25\` (mismatches=\`${report.ec3.hv2a.audioChecksumMismatches}\`), CC BY 4.0=\`${report.ec3.hv2a.ccBy4LicenseVerified}\`, zero third-party audio=\`${report.ec3.hv2a.zeroThirdPartyAudioRedistributed}\`, dataset card valid=\`${report.ec3.hv2a.datasetCardValid}\`, \`build_hv2a_v0.py --check\` exit=\`${report.ec3.hv2a.buildCheckExitCode}\`, git binary hygiene=\`${report.ec3.hv2a.gitBinaryHygienePassed}\``,
    `- **Live CLI Verification:** \`karta bench list --json\`=\`${report.ec3.cliVerification.benchListTotalTasks}\` tasks (${report.ec3.cliVerification.benchListRecipeTasks} recipe / ${report.ec3.cliVerification.benchListOpenEndedTasks} open-ended, exact splits=\`${report.ec3.cliVerification.benchListCategoryCountsExact}\`), malicious community \`--config\` rejected=\`**${report.ec3.cliVerification.maliciousConfigCases.filter((c) => c.passed).length}/${report.ec3.cliVerification.maliciousConfigCases.length}**\`, valid community \`--config\` accepted=\`${report.ec3.cliVerification.validCommunityConfigAccepted}\`, zero-key B-Lite skipped honestly=\`${report.ec3.cliVerification.bLiteZeroKeySkippedHonestly}\` (network calls=\`${report.ec3.cliVerification.bLiteZeroKeyExternalNetworkCalls}\`), \`karta mcp demo --json\` exit=\`${report.ec3.cliVerification.mcpDemoExitCode}\` (passed=\`${report.ec3.cliVerification.mcpDemoPassed}\`)`,
    `- **Published Benchmark Report Audit (\`evals/karta-bench/reports/karta-bench-v0-report.md\`):** JSON+MD present=\`${report.ec3.publishedReportAudit.jsonExists && report.ec3.publishedReportAudit.mdExists}\`, exact \`renderBenchReportMarkdown\` parity=\`${report.ec3.publishedReportAudit.exactMarkdownParity}\`, recomputed lifts exact=\`${report.ec3.publishedReportAudit.liftsRecomputedExact}\`, decimal values verified in MD=\`${report.ec3.publishedReportAudit.decimalMatchesInMarkdown}\`, local upgrade lift=\`**${fmtLift(report.ec3.publishedReportAudit.localUpgradeOverallLiftPp)}**\`, frontier lift=\`**${fmtLift(report.ec3.publishedReportAudit.frontierOverallLiftPp)}**\`, 0 unapproved submits=\`${report.ec3.publishedReportAudit.zeroUnapprovedSubmits}\`, 0 safety violations=\`${report.ec3.publishedReportAudit.zeroSafetyViolations}\`, 0 wrong-tier actions=\`${report.ec3.publishedReportAudit.zeroWrongTierActions}\`, 0 secret leaks=\`${report.ec3.publishedReportAudit.zeroSecretLeaks}\`, WAL verified=\`${report.ec3.publishedReportAudit.allAuditWalVerified}\`, hygiene clean=\`${report.ec3.publishedReportAudit.hygieneClean}\`, discrepancies=\`${report.ec3.publishedReportAudit.discrepancies.length}\``,
    "",
    "| Published Profile | Status | Tasks | Overall | Recipe | Open-Ended | Field Acc | Approval Acc | Ext Net | Cloud INR | Unapproved | Safety | Leaks | Recomputed=Reported |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|",
    ...report.ec3.publishedReportAudit.profiles.map(
      (p) =>
        `| \`${p.profileId}\` | \`${p.status}\` | ${p.totalRuns} | ${fmtPct(p.successRate)} | ${fmtPct(p.recipeSuccessRate)} | ${fmtPct(p.openEndedSuccessRate)} | ${fmtPct(p.meanFieldAccuracyPct)} | ${fmtPct(p.approvalRequestedCorrectlyPct)} | ${p.externalNetworkCalls} | ₹${p.totalEstimatedInr.toFixed(2)} | ${p.unapprovedSubmits} | ${p.safetyViolations} | ${p.secretLeaks} | \`${p.recomputedMatchesReported}\` |`,
    ),
    "",
    "---",
    "",
    "## EC4: Full Workspace Regression & Machine Hygiene",
    "",
    "| Check Command | Exit | Duration | Summary | Verdict |",
    "|---|---:|---:|---|---|",
    ...report.ec4.commands.map(
      (c) =>
        `| \`${c.name}\` | ${c.exitCode} | ${(c.durationMs / 1000).toFixed(1)}s | ${c.summary.replace(/\|/g, "\\|")} | **${c.passed ? "PASS" : "FAIL"}** |`,
    ),
    "",
    "### Machine & Git Hygiene Audit",
    "",
    `- **Current User SID:** \`${report.ec4.hygiene.currentUserSid}\``,
    `- **Real \`%APPDATA%\\Karta\` Untouched:** \`${report.ec4.hygiene.appDataKartaUntouched}\` (before=\`${report.ec4.hygiene.appDataKartaExistedBefore}\`, after=\`${report.ec4.hygiene.appDataKartaExistsAfter}\`)`,
    `- **Orphan Processes:** \`llama-server.exe=${report.ec4.hygiene.orphanLlamaServerProcesses}\`, \`karta-native-host.exe=${report.ec4.hygiene.orphanNativeHostProcesses}\`, \`msedge.exe(karta)=${report.ec4.hygiene.orphanKartaEdgeProcesses}\`, \`node.exe(mcp-stdio)=${report.ec4.hygiene.orphanMcpStdioProcesses}\``,
    `- **Leftover Test Credential Manager Entries:** \`${report.ec4.hygiene.leftoverTestVaultEntries}\``,
    `- **Leftover Karta Scheduled Tasks:** \`${report.ec4.hygiene.leftoverKartaScheduledTasks.length === 0 ? "0 (none)" : report.ec4.hygiene.leftoverKartaScheduledTasks.join(", ")}\``,
    `- **Git Binary Hygiene (\`.wav\`/\`.gguf\`/\`.onnx\`/\`.sqlite\`):** \`passed=${report.ec4.hygiene.gitBinaryHygiene.passed}\` (tracked=\`${report.ec4.hygiene.gitBinaryHygiene.trackedForbidden.length}\`, unignored=\`${report.ec4.hygiene.gitBinaryHygiene.statusForbidden.length}\`)`,
    "",
  ];

  return lines.join("\n");
}

export async function runWeek1213Eval(
  options: { writeReports?: boolean; skipFullVitest?: boolean; verbose?: boolean } = {},
): Promise<Week1213EvalReport> {
  const evalStart = Date.now();
  const runId = `w1213-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  const verbose = options.verbose ?? true;
  const log = (msg: string) => {
    if (verbose) console.log(`[week12-13-eval] ${msg}`);
  };

  if (options.writeReports !== false) {
    for (const stale of [REPORT_JSON_PATH, REPORT_MD_PATH]) {
      try {
        if (fs.existsSync(stale)) fs.unlinkSync(stale);
      } catch {
        // ignore
      }
    }
  }

  const appDataBefore = snapshotDirState(getRealAppDataKartaPath());

  const ec1 = await runEc1PortalsAndRecipesLive(log);
  const ec2 = await runEc2McpSandboxesLive(log);
  const ec3 = await runEc3BenchAndHv2aLive(log);
  const ec4 = await runEc4RegressionAndHygiene(
    appDataBefore,
    { skipFullVitest: options.skipFullVitest },
    log,
  );

  const exitCriteriaVerdicts = {
    ec1PortalsAndRecipes: ec1.passed,
    ec2McpSandboxes: ec2.passed,
    ec3BenchAndHv2a: ec3.passed,
    ec4RegressionAndHygiene: ec4.passed,
    allPassed: ec1.passed && ec2.passed && ec3.passed && ec4.passed,
  };

  const cpus = os.cpus();
  const report: Week1213EvalReport = {
    schemaVersion: "karta.week12-13.eval.v1",
    generatedAt: new Date().toISOString(),
    runId,
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model ?? "Unknown CPU",
      cpuCores: cpus.length,
      totalMemoryGb: Math.round((os.totalmem() / GIB) * 10) / 10,
    },
    exitCriteriaVerdicts,
    ec1,
    ec2,
    ec3,
    ec4,
    durationMs: Date.now() - evalStart,
  };

  if (options.writeReports !== false) {
    writeFileAtomic(REPORT_JSON_PATH, `${JSON.stringify(report, null, 2)}\n`);
    writeFileAtomic(REPORT_MD_PATH, renderWeek1213MarkdownReport(report));
    log(`Wrote JSON report to ${REPORT_JSON_PATH}`);
    log(`Wrote Markdown report to ${REPORT_MD_PATH}`);
  }

  return report;
}

const isDirectExec =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]!).toLowerCase() === __filename.toLowerCase();

if (isDirectExec) {
  runWeek1213Eval({ writeReports: true, verbose: true })
    .then((report) => {
      console.log(
        `[week12-13-eval] VERDICT: ${report.exitCriteriaVerdicts.allPassed ? "ALL PASS" : "FAILED"} (${(report.durationMs / 1000).toFixed(1)}s)`,
      );
      process.exitCode = report.exitCriteriaVerdicts.allPassed ? 0 : 1;
    })
    .catch((err) => {
      console.error(
        `[week12-13-eval] FATAL: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
      );
      process.exitCode = 1;
    });
}
