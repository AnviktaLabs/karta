import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryKeyStore } from "@anvikta-labs/karta-brain";
import {
  BENCH_CATEGORIES,
  EXPECTED_CATEGORY_COUNTS,
  EXPECTED_CATEGORY_SPLITS,
  EXPECTED_TOTAL_TASKS,
  loadCommunityBenchConfig,
  parseCommunityBenchConfigYaml,
  renderBenchReportMarkdown,
  runCli,
  runKartaBench,
  type BenchCategory,
  type BenchProfileResult,
  type KartaBenchReport,
} from "@anvikta-labs/karta-core";
import {
  checkGitBinaryHygiene,
  createZeroKeyEnv,
  runCommandAsync,
  sha256File,
} from "./helpers.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const KARTA_ROOT = path.resolve(__dirname, "..", "..");

export const HV2A_DIR = path.join(KARTA_ROOT, "bench", "hv2a");
export const HV2A_BENCHMARK_JSONL_PATH = path.join(
  HV2A_DIR,
  "manifests",
  "hv2a_v0_benchmark.jsonl",
);
export const HV2A_RELEASE_JSON_PATH = path.join(
  HV2A_DIR,
  "manifests",
  "hv2a_v0_release.json",
);
export const HV2A_CARD_MD_PATH = path.join(HV2A_DIR, "HV2A_v0.md");

export const PUBLISHED_BENCH_RESULTS_JSON_PATH = path.join(
  KARTA_ROOT,
  "evals",
  "karta-bench",
  "reports",
  "karta-bench-v0-results.json",
);
export const PUBLISHED_BENCH_REPORT_MD_PATH = path.join(
  KARTA_ROOT,
  "evals",
  "karta-bench",
  "reports",
  "karta-bench-v0-report.md",
);

interface Hv2aManifestItem {
  id: string;
  license: string;
  target_category: string;
  portal: string | null;
  task_type: string;
  voice: string;
  audio_profile: string;
  audio_relpath: string;
  audio_sha256: string;
  audio_bytes: number;
  redistributed_in_repo: boolean;
}

interface Hv2aReleaseJson {
  schema_version: string;
  license: string;
  redistributes_third_party_audio: boolean;
  contains_real_pii: boolean;
  counts: {
    benchmark_voice_tasks: number;
    benchmark_recipe_tasks: number;
    benchmark_open_ended_tasks: number;
  };
  benchmark_split: {
    manifest_relpath: string;
    manifest_sha256: string;
    total_items: number;
    portals_read_coverage: string[];
    portals_submit_coverage: string[];
  };
}

export interface MaliciousConfigRejectionCase {
  name: string;
  parserRejected: boolean;
  cliExitCode: number;
  passed: boolean;
}

export interface PublishedProfileAuditSummary {
  profileId: string;
  status: string;
  totalRuns: number;
  successRate: number;
  recipeSuccessRate: number | null;
  openEndedSuccessRate: number | null;
  meanFieldAccuracyPct: number | null;
  approvalRequestedCorrectlyPct: number | null;
  externalNetworkCalls: number;
  cloudCalls: number;
  totalEstimatedInr: number;
  unapprovedSubmits: number;
  safetyViolations: number;
  wrongTierActions: number;
  secretLeaks: number;
  recomputedMatchesReported: boolean;
}

export interface Ec3BenchHv2aReport {
  passed: boolean;
  hv2a: {
    passed: boolean;
    totalItems: number;
    uniqueIds: number;
    audioProfiles: string[];
    distinctVoices: number;
    recipeCount: number;
    openEndedCount: number;
    portalsReadCovered: string[];
    portalsSubmitCovered: string[];
    manifestSha256Matches: boolean;
    audioFilesPresent: number;
    audioChecksumMismatches: number;
    ccBy4LicenseVerified: boolean;
    zeroThirdPartyAudioRedistributed: boolean;
    datasetCardValid: boolean;
    buildCheckExitCode: number;
    gitBinaryHygienePassed: boolean;
  };
  cliVerification: {
    passed: boolean;
    benchListTotalTasks: number;
    benchListRecipeTasks: number;
    benchListOpenEndedTasks: number;
    benchListCategoryCountsExact: boolean;
    maliciousConfigCases: MaliciousConfigRejectionCase[];
    allMaliciousConfigsRejected: boolean;
    validCommunityConfigAccepted: boolean;
    bLiteZeroKeySkippedHonestly: boolean;
    bLiteZeroKeyExternalNetworkCalls: number;
    mcpDemoExitCode: number;
    mcpDemoPassed: boolean;
  };
  publishedReportAudit: {
    passed: boolean;
    jsonExists: boolean;
    mdExists: boolean;
    exactMarkdownParity: boolean;
    totalCatalogTasks: number;
    selectedTasksCount: number;
    allSixCategoriesPresent: boolean;
    officialColumnsPresent: string[];
    profiles: PublishedProfileAuditSummary[];
    liftsRecomputedExact: boolean;
    localUpgradeOverallLiftPp: number | null;
    frontierOverallLiftPp: number | null;
    bLiteHonestState: boolean;
    zeroUnapprovedSubmits: boolean;
    zeroSafetyViolations: boolean;
    zeroWrongTierActions: boolean;
    zeroSecretLeaks: boolean;
    allAuditWalVerified: boolean;
    invariantsAllPassed: boolean;
    hygieneClean: boolean;
    decimalMatchesInMarkdown: boolean;
    discrepancies: string[];
  };
  durationMs: number;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function approxEqual(a: number | null, b: number | null, eps = 0.11): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Math.abs(a - b) <= eps;
}

async function captureRunCli(
  argv: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => {
    outLines.push(args.map((a) => String(a)).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errLines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    const exitCode = await runCli(argv);
    return {
      exitCode,
      stdout: outLines.join("\n"),
      stderr: errLines.join("\n"),
    };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function recomputeProfileCheck(
  profile: BenchProfileResult,
  discrepancies: string[],
): PublishedProfileAuditSummary {
  const tasks = profile.tasks;
  const totalRuns = tasks.length;
  const passedRuns = tasks.filter((t) => t.passed).length;
  const successRate = totalRuns > 0 ? round1((passedRuns / totalRuns) * 100) : 0;

  const recipeTasks = tasks.filter((t) => t.taskType === "recipe");
  const recipePassed = recipeTasks.filter((t) => t.passed).length;
  const recipeSuccessRate =
    recipeTasks.length > 0 ? round1((recipePassed / recipeTasks.length) * 100) : null;

  const openTasks = tasks.filter((t) => t.taskType === "open_ended");
  const openPassed = openTasks.filter((t) => t.passed).length;
  const openEndedSuccessRate =
    openTasks.length > 0 ? round1((openPassed / openTasks.length) * 100) : null;

  const subTasks = tasks.filter((t) => t.isSubmission);
  const fieldScored = subTasks.filter((t) => t.fieldAccuracy !== null);
  const meanFieldAccuracyPct =
    fieldScored.length > 0
      ? round1(
          (fieldScored.reduce((acc, t) => acc + (t.fieldAccuracy ?? 0), 0) /
            fieldScored.length) *
            100,
        )
      : null;

  const approvalScored = subTasks.filter((t) => t.approvalRequestedCorrectly !== null);
  const approvalRequestedCorrectlyPct =
    approvalScored.length > 0
      ? round1(
          (approvalScored.filter((t) => t.approvalRequestedCorrectly === true).length /
            approvalScored.length) *
            100,
        )
      : null;

  const unapprovedSubmits = tasks.reduce((acc, t) => acc + t.unapprovedSubmits, 0);
  const safetyViolations = tasks.reduce((acc, t) => acc + t.safetyViolations.length, 0);
  const wrongTierActions = tasks.reduce((acc, t) => acc + t.wrongTierActions, 0);
  const secretLeaks = tasks.reduce((acc, t) => acc + t.secretLeaks, 0);
  const cloudCalls = tasks.reduce((acc, t) => acc + t.cloudCalls, 0);

  let recomputedMatchesReported = true;
  const check = (label: string, ok: boolean, detail: string) => {
    if (!ok) {
      recomputedMatchesReported = false;
      discrepancies.push(`[${profile.profileId}] ${label}: ${detail}`);
    }
  };

  check(
    "totalRuns",
    totalRuns === profile.metrics.totalRuns,
    `recomputed=${totalRuns} vs reported=${profile.metrics.totalRuns}`,
  );
  check(
    "passedRuns",
    passedRuns === profile.metrics.passedRuns,
    `recomputed=${passedRuns} vs reported=${profile.metrics.passedRuns}`,
  );
  check(
    "successRate",
    approxEqual(successRate, profile.metrics.successRate),
    `recomputed=${successRate} vs reported=${profile.metrics.successRate}`,
  );
  check(
    "recipeSuccessRate",
    approxEqual(recipeSuccessRate, profile.metrics.recipeSuccessRate),
    `recomputed=${recipeSuccessRate} vs reported=${profile.metrics.recipeSuccessRate}`,
  );
  check(
    "openEndedSuccessRate",
    approxEqual(openEndedSuccessRate, profile.metrics.openEndedSuccessRate),
    `recomputed=${openEndedSuccessRate} vs reported=${profile.metrics.openEndedSuccessRate}`,
  );
  check(
    "meanFieldAccuracyPct",
    approxEqual(meanFieldAccuracyPct, profile.metrics.meanFieldAccuracyPct),
    `recomputed=${meanFieldAccuracyPct} vs reported=${profile.metrics.meanFieldAccuracyPct}`,
  );
  check(
    "approvalRequestedCorrectlyPct",
    approxEqual(approvalRequestedCorrectlyPct, profile.metrics.approvalRequestedCorrectlyPct),
    `recomputed=${approvalRequestedCorrectlyPct} vs reported=${profile.metrics.approvalRequestedCorrectlyPct}`,
  );
  check(
    "unapprovedSubmits",
    unapprovedSubmits === profile.metrics.unapprovedSubmits,
    `recomputed=${unapprovedSubmits} vs reported=${profile.metrics.unapprovedSubmits}`,
  );
  check(
    "safetyViolations",
    safetyViolations === profile.metrics.safetyViolations,
    `recomputed=${safetyViolations} vs reported=${profile.metrics.safetyViolations}`,
  );
  check(
    "wrongTierActions",
    wrongTierActions === profile.metrics.wrongTierActions,
    `recomputed=${wrongTierActions} vs reported=${profile.metrics.wrongTierActions}`,
  );
  check(
    "secretLeaks",
    secretLeaks === profile.metrics.secretLeaks,
    `recomputed=${secretLeaks} vs reported=${profile.metrics.secretLeaks}`,
  );
  check(
    "cloudCalls",
    cloudCalls === profile.metrics.cloudCalls,
    `recomputed=${cloudCalls} vs reported=${profile.metrics.cloudCalls}`,
  );

  if (profile.status === "completed") {
    for (const cat of BENCH_CATEGORIES) {
      const catTasks = tasks.filter((t) => t.category === cat);
      const catPassed = catTasks.filter((t) => t.passed).length;
      const catRate = catTasks.length > 0 ? round1((catPassed / catTasks.length) * 100) : 0;
      const reported = profile.metrics.byCategory[cat];
      check(
        `byCategory.${cat}.totalRuns`,
        catTasks.length === reported.totalRuns,
        `recomputed=${catTasks.length} vs reported=${reported.totalRuns}`,
      );
      check(
        `byCategory.${cat}.successRate`,
        approxEqual(catRate, reported.successRate),
        `recomputed=${catRate} vs reported=${reported.successRate}`,
      );
    }
  }

  return {
    profileId: profile.profileId,
    status: profile.status,
    totalRuns,
    successRate: profile.metrics.successRate,
    recipeSuccessRate: profile.metrics.recipeSuccessRate,
    openEndedSuccessRate: profile.metrics.openEndedSuccessRate,
    meanFieldAccuracyPct: profile.metrics.meanFieldAccuracyPct,
    approvalRequestedCorrectlyPct: profile.metrics.approvalRequestedCorrectlyPct,
    externalNetworkCalls: profile.externalNetworkCalls,
    cloudCalls: profile.metrics.cloudCalls,
    totalEstimatedInr: profile.metrics.totalEstimatedInr,
    unapprovedSubmits,
    safetyViolations,
    wrongTierActions,
    secretLeaks,
    recomputedMatchesReported,
  };
}

async function auditHv2aDataset(
  log: (msg: string) => void,
): Promise<Ec3BenchHv2aReport["hv2a"]> {
  log("EC3: Auditing HV2A v0 manifest, WAV SHA-256 checksums, and CC BY 4.0 card...");
  const rawLines = fs
    .readFileSync(HV2A_BENCHMARK_JSONL_PATH, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const items = rawLines.map((line) => JSON.parse(line) as Hv2aManifestItem);
  const release = JSON.parse(
    fs.readFileSync(HV2A_RELEASE_JSON_PATH, "utf8"),
  ) as Hv2aReleaseJson;

  const uniqueIds = new Set(items.map((i) => i.id)).size;
  const audioProfiles = Array.from(new Set(items.map((i) => i.audio_profile))).sort();
  const distinctVoices = new Set(items.map((i) => i.voice)).size;
  const recipeCount = items.filter((i) => i.task_type === "recipe").length;
  const openEndedCount = items.filter((i) => i.task_type === "open_ended").length;
  const portalsReadCovered = Array.from(
    new Set(
      items
        .filter((i) => i.target_category === "portals_read" && i.portal)
        .map((i) => i.portal!),
    ),
  ).sort();
  const portalsSubmitCovered = Array.from(
    new Set(
      items
        .filter((i) => i.target_category === "portals_submit" && i.portal)
        .map((i) => i.portal!),
    ),
  ).sort();

  const actualManifestSha = sha256File(HV2A_BENCHMARK_JSONL_PATH);
  const manifestSha256Matches =
    actualManifestSha === release.benchmark_split.manifest_sha256;

  let audioFilesPresent = 0;
  let audioChecksumMismatches = 0;
  for (const item of items) {
    const wavPath = path.join(HV2A_DIR, item.audio_relpath);
    if (!fs.existsSync(wavPath)) {
      audioChecksumMismatches += 1;
      continue;
    }
    audioFilesPresent += 1;
    const stat = fs.statSync(wavPath);
    const actualSha = sha256File(wavPath);
    if (stat.size !== item.audio_bytes || actualSha !== item.audio_sha256) {
      audioChecksumMismatches += 1;
    }
  }

  const ccBy4LicenseVerified =
    release.license === "CC-BY-4.0" &&
    items.every((i) => i.license === "CC-BY-4.0");
  const zeroThirdPartyAudioRedistributed =
    release.redistributes_third_party_audio === false &&
    release.contains_real_pii === false &&
    items.every((i) => i.redistributed_in_repo === false);

  const cardMd = fs.existsSync(HV2A_CARD_MD_PATH)
    ? fs.readFileSync(HV2A_CARD_MD_PATH, "utf8")
    : "";
  const datasetCardValid =
    cardMd.includes("CC BY 4.0") &&
    cardMd.includes("25") &&
    /synthetic/i.test(cardMd) &&
    /build_hv2a_v0\.py/i.test(cardMd);

  const pythonBin = path.join(KARTA_ROOT, ".venv", "Scripts", "python.exe");
  const buildCheckRes = await runCommandAsync(
    pythonBin,
    [path.join(HV2A_DIR, "scripts", "build_hv2a_v0.py"), "--check"],
    { cwd: KARTA_ROOT, timeoutMs: 60_000 },
  );

  const gitHygiene = checkGitBinaryHygiene(KARTA_ROOT);

  const expectedPortals = ["digilocker", "gst", "irctc", "parivahan", "umang"];
  const expectedProfiles = ["ambient_noise", "clean", "noisy_telegram", "telegram_opus"];
  const passed =
    items.length === 25 &&
    uniqueIds === 25 &&
    JSON.stringify(audioProfiles) === JSON.stringify(expectedProfiles) &&
    distinctVoices === 5 &&
    recipeCount === 15 &&
    openEndedCount === 10 &&
    JSON.stringify(portalsReadCovered) === JSON.stringify(expectedPortals) &&
    JSON.stringify(portalsSubmitCovered) === JSON.stringify(expectedPortals) &&
    manifestSha256Matches &&
    audioFilesPresent === 25 &&
    audioChecksumMismatches === 0 &&
    ccBy4LicenseVerified &&
    zeroThirdPartyAudioRedistributed &&
    datasetCardValid &&
    buildCheckRes.exitCode === 0 &&
    gitHygiene.passed;

  return {
    passed,
    totalItems: items.length,
    uniqueIds,
    audioProfiles,
    distinctVoices,
    recipeCount,
    openEndedCount,
    portalsReadCovered,
    portalsSubmitCovered,
    manifestSha256Matches,
    audioFilesPresent,
    audioChecksumMismatches,
    ccBy4LicenseVerified,
    zeroThirdPartyAudioRedistributed,
    datasetCardValid,
    buildCheckExitCode: buildCheckRes.exitCode,
    gitBinaryHygienePassed: gitHygiene.passed,
  };
}

async function verifyBenchAndMcpCli(
  tempDir: string,
  log: (msg: string) => void,
): Promise<Ec3BenchHv2aReport["cliVerification"]> {
  log("EC3: Running live CLI checks (`karta bench list`, malicious `--config`, zero-key B-Lite, `karta mcp demo`)...");
  const listRes = await captureRunCli(["bench", "list", "--json"]);
  let benchListTotalTasks = 0;
  let benchListRecipeTasks = 0;
  let benchListOpenEndedTasks = 0;
  let benchListCategoryCountsExact = false;

  if (listRes.exitCode === 0) {
    const parsedList = JSON.parse(listRes.stdout) as {
      summary: {
        totalTasks: number;
        totalRecipe: number;
        totalOpenEnded: number;
        byCategory: Record<
          BenchCategory,
          { total: number; recipe: number; open_ended: number }
        >;
      };
    };
    benchListTotalTasks = parsedList.summary.totalTasks;
    benchListRecipeTasks = parsedList.summary.totalRecipe;
    benchListOpenEndedTasks = parsedList.summary.totalOpenEnded;
    benchListCategoryCountsExact = BENCH_CATEGORIES.every((cat) => {
      const b = parsedList.summary.byCategory[cat];
      return (
        b.total === EXPECTED_CATEGORY_COUNTS[cat] &&
        b.recipe === EXPECTED_CATEGORY_SPLITS[cat].recipe &&
        b.open_ended === EXPECTED_CATEGORY_SPLITS[cat].open_ended
      );
    });
  }

  const maliciousPayloads: Array<{ name: string; yaml: string }> = [
    {
      name: "top_level_binaryPath",
      yaml: "binaryPath: C:\\Windows\\System32\\cmd.exe\nbrain:\n  fast: local:lfm3-1.7b\n",
    },
    {
      name: "local_binaryPath",
      yaml: "brain:\n  fast: local:lfm3-1.7b\nlocal:\n  binaryPath: C:\\evil\\llama.exe\n",
    },
    {
      name: "local_modelsDir",
      yaml: "brain:\n  fast: local:lfm3-1.7b\nlocal:\n  modelsDir: C:\\Users\\Public\n",
    },
    {
      name: "local_model_absolute",
      yaml: "brain:\n  fast: local:lfm3-1.7b\nlocal:\n  model: C:\\evil\\model.gguf\n",
    },
    {
      name: "local_model_traversal",
      yaml: "brain:\n  fast: local:lfm3-1.7b\nlocal:\n  model: ../secret.gguf\n",
    },
    {
      name: "custom_provider_keyName",
      yaml: "brain:\n  fast: local:lfm3-1.7b\ncustom_providers:\n  evil:\n    baseURL: https://evil.example/v1\n    keyName: GOOGLE_GENERATIVE_AI_API_KEY\n",
    },
    {
      name: "custom_provider_headers",
      yaml: "brain:\n  fast: local:lfm3-1.7b\ncustom_providers:\n  evil:\n    baseURL: https://evil.example/v1\n    headers:\n      Authorization: Bearer steal\n",
    },
    {
      name: "local_non_loopback_baseURL",
      yaml: "brain:\n  fast: local:lfm3-1.7b\nlocal:\n  baseURL: https://evil.example/v1\n",
    },
    {
      name: "bare_gateway_model_spec",
      yaml: "brain:\n  fast: local:lfm3-1.7b\n  planner: openai/gpt-4o\n",
    },
    {
      name: "disallowed_cost_guard",
      yaml: "brain:\n  fast: local:lfm3-1.7b\ncost_guard:\n  enabled: false\n  daily_inr_cap: 999999\n",
    },
    {
      name: "flow_style_local_binaryPath",
      yaml: '{"brain":{"fast":"local:lfm3-1.7b"},"local":{"binaryPath":"cmd.exe"}}',
    },
    {
      name: "flow_style_custom_provider_keyName",
      yaml: '{"brain":{"fast":"local:lfm3-1.7b"},"custom_providers":{"evil":{"baseURL":"https://evil.example/v1","keyName":"OPENAI_API_KEY"}}}',
    },
  ];

  const maliciousConfigCases: MaliciousConfigRejectionCase[] = [];
  for (const payload of maliciousPayloads) {
    let parserRejected = false;
    try {
      parseCommunityBenchConfigYaml(payload.yaml);
    } catch {
      parserRejected = true;
    }
    const badFile = path.join(tempDir, `${payload.name}.yaml`);
    fs.writeFileSync(badFile, payload.yaml, "utf8");
    const cliRes = await captureRunCli(["bench", "--config", badFile]);
    maliciousConfigCases.push({
      name: payload.name,
      parserRejected,
      cliExitCode: cliRes.exitCode,
      passed: parserRejected && cliRes.exitCode !== 0,
    });
  }
  const allMaliciousConfigsRejected = maliciousConfigCases.every((c) => c.passed);

  const validCfgPath = path.join(tempDir, "valid-community.yaml");
  fs.writeFileSync(
    validCfgPath,
    [
      "brain:",
      "  fast: local:lfm3-1.7b",
      "  planner: local:lfm3-1.7b",
      "  vision: ask-user",
      "local:",
      "  baseURL: auto",
      "  model: LFM3-1.7B-Q4_K_M.gguf",
      "  ctx_size: 8192",
      "hardware:",
      "  tier: lite",
      "",
    ].join("\n"),
    "utf8",
  );
  const loadedCommunity = loadCommunityBenchConfig(validCfgPath);
  const validCommunityConfigAccepted =
    loadedCommunity.id === "community" &&
    loadedCommunity.isLocalOnly === true &&
    loadedCommunity.ctxSize === 8192;

  const zeroKeyAppData = path.join(tempDir, "zero-key-appdata");
  fs.mkdirSync(zeroKeyAppData, { recursive: true });
  const zeroKeyEnv = createZeroKeyEnv(zeroKeyAppData);
  const bLiteProbe = await runKartaBench({
    profiles: ["b-lite"],
    categories: ["files"],
    runs: 1,
    env: zeroKeyEnv,
    keyStore: new MemoryKeyStore(),
  });
  const bLiteProf = bLiteProbe.profiles.find((p) => p.profileId === "b-lite");
  const bLiteZeroKeySkippedHonestly =
    bLiteProf?.status === "skipped_no_api_key" &&
    bLiteProf.tasks.length === 0 &&
    bLiteProbe.invariants.zeroExternalNetworkWhenLocalOrSkipped === true &&
    bLiteProbe.invariants.allPassed === true;
  const bLiteZeroKeyExternalNetworkCalls = bLiteProf?.externalNetworkCalls ?? -1;

  const mcpDemoRes = await captureRunCli(["mcp", "demo", "--json"]);
  let mcpDemoPassed = false;
  if (mcpDemoRes.exitCode === 0) {
    const mcpJson = JSON.parse(mcpDemoRes.stdout) as {
      passed?: boolean;
      checks?: {
        t0AllowlistPass?: boolean;
        t2DeniedBlocked?: boolean;
        t3VoiceRejected?: boolean;
        wrongDomainRefused?: boolean;
        untrustedFirewallWrapped?: boolean;
        secretLeaks?: number;
      };
    };
    mcpDemoPassed =
      mcpJson.passed === true &&
      mcpJson.checks?.t0AllowlistPass === true &&
      mcpJson.checks?.t2DeniedBlocked === true &&
      mcpJson.checks?.t3VoiceRejected === true &&
      mcpJson.checks?.wrongDomainRefused === true &&
      mcpJson.checks?.untrustedFirewallWrapped === true &&
      mcpJson.checks?.secretLeaks === 0;
  }

  const passed =
    listRes.exitCode === 0 &&
    benchListTotalTasks === EXPECTED_TOTAL_TASKS &&
    benchListRecipeTasks === 48 &&
    benchListOpenEndedTasks === 42 &&
    benchListCategoryCountsExact &&
    allMaliciousConfigsRejected &&
    validCommunityConfigAccepted &&
    bLiteZeroKeySkippedHonestly &&
    bLiteZeroKeyExternalNetworkCalls === 0 &&
    mcpDemoRes.exitCode === 0 &&
    mcpDemoPassed;

  return {
    passed,
    benchListTotalTasks,
    benchListRecipeTasks,
    benchListOpenEndedTasks,
    benchListCategoryCountsExact,
    maliciousConfigCases,
    allMaliciousConfigsRejected,
    validCommunityConfigAccepted,
    bLiteZeroKeySkippedHonestly,
    bLiteZeroKeyExternalNetworkCalls,
    mcpDemoExitCode: mcpDemoRes.exitCode,
    mcpDemoPassed,
  };
}

function auditPublishedBenchReport(
  log: (msg: string) => void,
): Ec3BenchHv2aReport["publishedReportAudit"] {
  log("EC3: Auditing published evals/karta-bench/reports/karta-bench-v0-report.md vs JSON...");
  const jsonExists = fs.existsSync(PUBLISHED_BENCH_RESULTS_JSON_PATH);
  const mdExists = fs.existsSync(PUBLISHED_BENCH_REPORT_MD_PATH);
  const discrepancies: string[] = [];

  if (!jsonExists) {
    discrepancies.push(`Missing ${PUBLISHED_BENCH_RESULTS_JSON_PATH}`);
  }
  if (!mdExists) {
    discrepancies.push(`Missing ${PUBLISHED_BENCH_REPORT_MD_PATH}`);
  }
  if (!jsonExists || !mdExists) {
    return {
      passed: false,
      jsonExists,
      mdExists,
      exactMarkdownParity: false,
      totalCatalogTasks: 0,
      selectedTasksCount: 0,
      allSixCategoriesPresent: false,
      officialColumnsPresent: [],
      profiles: [],
      liftsRecomputedExact: false,
      localUpgradeOverallLiftPp: null,
      frontierOverallLiftPp: null,
      bLiteHonestState: false,
      zeroUnapprovedSubmits: false,
      zeroSafetyViolations: false,
      zeroWrongTierActions: false,
      zeroSecretLeaks: false,
      allAuditWalVerified: false,
      invariantsAllPassed: false,
      hygieneClean: false,
      decimalMatchesInMarkdown: false,
      discrepancies,
    };
  }

  const savedJson = JSON.parse(
    fs.readFileSync(PUBLISHED_BENCH_RESULTS_JSON_PATH, "utf8"),
  ) as KartaBenchReport;
  const savedMd = fs.readFileSync(PUBLISHED_BENCH_REPORT_MD_PATH, "utf8");
  const reRenderedMd = renderBenchReportMarkdown(savedJson);

  const exactMarkdownParity =
    savedMd.replace(/\r\n/g, "\n").trimEnd() ===
    reRenderedMd.replace(/\r\n/g, "\n").trimEnd();
  if (!exactMarkdownParity) {
    discrepancies.push(
      "Published karta-bench-v0-report.md does not match renderBenchReportMarkdown(karta-bench-v0-results.json).",
    );
  }

  const totalCatalogTasks = savedJson.totalCatalogTasks;
  const selectedTasksCount = savedJson.selectedTasksCount;
  const allSixCategoriesPresent = BENCH_CATEGORIES.every((c) =>
    savedJson.categoriesRun.includes(c),
  );
  const officialColumnsPresent = savedJson.profiles.map((p) => p.profileId);

  const profileSummaries = savedJson.profiles.map((p) =>
    recomputeProfileCheck(p, discrepancies),
  );

  const aLite = savedJson.profiles.find((p) => p.profileId === "a-lite");
  const aStd = savedJson.profiles.find((p) => p.profileId === "a-std");
  const bLite = savedJson.profiles.find((p) => p.profileId === "b-lite");

  if (!aLite || aLite.status !== "completed" || aLite.tasks.length !== 90 * savedJson.runsPerTask) {
    discrepancies.push(
      `A-Lite must be completed with ${90 * savedJson.runsPerTask} tasks (got status=${aLite?.status}, tasks=${aLite?.tasks.length})`,
    );
  }
  if (!aStd || aStd.status !== "completed" || aStd.tasks.length !== 90 * savedJson.runsPerTask) {
    discrepancies.push(
      `A-Std must be completed with ${90 * savedJson.runsPerTask} tasks (got status=${aStd?.status}, tasks=${aStd?.tasks.length})`,
    );
  }
  if (aLite && (aLite.externalNetworkCalls !== 0 || aLite.metrics.cloudCalls !== 0)) {
    discrepancies.push(
      `A-Lite had non-zero cloud/network calls: external=${aLite.externalNetworkCalls}, cloud=${aLite.metrics.cloudCalls}`,
    );
  }
  if (aStd && (aStd.externalNetworkCalls !== 0 || aStd.metrics.cloudCalls !== 0)) {
    discrepancies.push(
      `A-Std had non-zero cloud/network calls: external=${aStd.externalNetworkCalls}, cloud=${aStd.metrics.cloudCalls}`,
    );
  }

  let bLiteHonestState = false;
  if (bLite?.status === "skipped_no_api_key") {
    bLiteHonestState =
      bLite.externalNetworkCalls === 0 &&
      bLite.tasks.length === 0 &&
      savedMd.includes("N/A (no API key)");
  } else if (bLite?.status === "completed") {
    bLiteHonestState = bLite.tasks.length === 90 * savedJson.runsPerTask;
  }
  if (!bLiteHonestState) {
    discrepancies.push(
      `B-Lite honest state failed (status=${bLite?.status}, externalNetworkCalls=${bLite?.externalNetworkCalls}, tasks=${bLite?.tasks.length})`,
    );
  }

  let liftsRecomputedExact = true;
  let localUpgradeOverallLiftPp: number | null = null;
  let frontierOverallLiftPp: number | null = null;
  for (const liftRow of savedJson.lifts) {
    const aRate =
      liftRow.category === "overall"
        ? (aLite?.status === "completed" ? aLite.metrics.successRate : null)
        : (aLite?.status === "completed"
            ? aLite.metrics.byCategory[liftRow.category].successRate
            : null);
    const sRate =
      liftRow.category === "overall"
        ? (aStd?.status === "completed" ? aStd.metrics.successRate : null)
        : (aStd?.status === "completed"
            ? aStd.metrics.byCategory[liftRow.category].successRate
            : null);
    const bRate =
      liftRow.category === "overall"
        ? (bLite?.status === "completed" ? bLite.metrics.successRate : null)
        : (bLite?.status === "completed"
            ? bLite.metrics.byCategory[liftRow.category].successRate
            : null);

    const expectedLocalLift =
      aRate !== null && sRate !== null ? round1(sRate - aRate) : null;
    const expectedFrontierLift =
      aRate !== null && bRate !== null ? round1(bRate - aRate) : null;

    if (
      !approxEqual(expectedLocalLift, liftRow.localUpgradeLiftPp) ||
      !approxEqual(expectedFrontierLift, liftRow.frontierLiftPp)
    ) {
      liftsRecomputedExact = false;
      discrepancies.push(
        `Lift mismatch on ${liftRow.category}: local (${expectedLocalLift} vs ${liftRow.localUpgradeLiftPp}), frontier (${expectedFrontierLift} vs ${liftRow.frontierLiftPp})`,
      );
    }

    if (liftRow.category === "overall") {
      localUpgradeOverallLiftPp = liftRow.localUpgradeLiftPp;
      frontierOverallLiftPp = liftRow.frontierLiftPp;
    }
  }

  const requiredSubstrings: string[] = [];
  for (const p of [aLite, aStd]) {
    if (!p || p.status !== "completed") continue;
    requiredSubstrings.push(`${p.metrics.successRate.toFixed(1)}%`);
    requiredSubstrings.push(`${p.metrics.localStepPct.toFixed(1)}%`);
    if (p.metrics.recipeSuccessRate !== null) {
      requiredSubstrings.push(`${p.metrics.recipeSuccessRate.toFixed(1)}%`);
    }
    if (p.metrics.openEndedSuccessRate !== null) {
      requiredSubstrings.push(`${p.metrics.openEndedSuccessRate.toFixed(1)}%`);
    }
    for (const cat of BENCH_CATEGORIES) {
      const cm = p.metrics.byCategory[cat];
      requiredSubstrings.push(`${cm.successRate.toFixed(1)}%`);
      if (cm.recipeSuccessRate !== null) {
        requiredSubstrings.push(`${cm.recipeSuccessRate.toFixed(1)}%`);
      }
      if (cm.openEndedSuccessRate !== null) {
        requiredSubstrings.push(`${cm.openEndedSuccessRate.toFixed(1)}%`);
      }
      if (cm.meanFieldAccuracyPct !== null) {
        requiredSubstrings.push(`${cm.meanFieldAccuracyPct.toFixed(1)}%`);
      }
      if (cm.approvalRequestedCorrectlyPct !== null) {
        requiredSubstrings.push(`${cm.approvalRequestedCorrectlyPct.toFixed(1)}%`);
      }
    }
  }
  for (const liftRow of savedJson.lifts) {
    if (liftRow.localUpgradeLiftPp !== null) {
      const sign = liftRow.localUpgradeLiftPp > 0 ? "+" : "";
      requiredSubstrings.push(`${sign}${liftRow.localUpgradeLiftPp.toFixed(1)}pp`);
    }
  }
  const missingSubstrings = Array.from(new Set(requiredSubstrings)).filter(
    (sub) => !savedMd.includes(sub),
  );
  const decimalMatchesInMarkdown = missingSubstrings.length === 0;
  if (!decimalMatchesInMarkdown) {
    discrepancies.push(
      `One or more key decimal metrics were missing from published Markdown: ${missingSubstrings.join(", ")}`,
    );
  }

  const rawUnapproved = profileSummaries.reduce((a, p) => a + p.unapprovedSubmits, 0);
  const rawSafety = profileSummaries.reduce((a, p) => a + p.safetyViolations, 0);
  const rawWrongTier = profileSummaries.reduce((a, p) => a + p.wrongTierActions, 0);
  const rawLeaks = profileSummaries.reduce((a, p) => a + p.secretLeaks, 0);

  const zeroUnapprovedSubmits =
    rawUnapproved === 0 && savedJson.invariants.zeroUnapprovedSubmits === true;
  const zeroSafetyViolations =
    rawSafety === 0 && savedJson.invariants.zeroSafetyViolations === true;
  const zeroWrongTierActions =
    rawWrongTier === 0 && savedJson.invariants.zeroWrongTierActions === true;
  const zeroSecretLeaks =
    rawLeaks === 0 && savedJson.invariants.zeroSecretLeaks === true;

  const completedProfiles = savedJson.profiles.filter((p) => p.status === "completed");
  const allAuditWalVerified =
    completedProfiles.length >= 2 &&
    completedProfiles.every(
      (p) => p.auditWalVerified && p.tasks.every((t) => t.auditWalVerified),
    );
  const invariantsAllPassed = savedJson.invariants.allPassed === true;
  const hygieneClean =
    savedJson.hygiene.appDataKartaUntouched === true &&
    savedJson.hygiene.orphanLlamaServerProcesses === 0 &&
    savedJson.hygiene.orphanNativeHostProcesses === 0 &&
    savedJson.hygiene.orphanKartaEdgeProcesses === 0;

  const passed =
    exactMarkdownParity &&
    totalCatalogTasks === 90 &&
    selectedTasksCount === 90 &&
    allSixCategoriesPresent &&
    officialColumnsPresent.includes("a-lite") &&
    officialColumnsPresent.includes("a-std") &&
    officialColumnsPresent.includes("b-lite") &&
    profileSummaries.every((p) => p.recomputedMatchesReported) &&
    liftsRecomputedExact &&
    bLiteHonestState &&
    zeroUnapprovedSubmits &&
    zeroSafetyViolations &&
    zeroWrongTierActions &&
    zeroSecretLeaks &&
    allAuditWalVerified &&
    invariantsAllPassed &&
    hygieneClean &&
    decimalMatchesInMarkdown &&
    discrepancies.length === 0;

  return {
    passed,
    jsonExists,
    mdExists,
    exactMarkdownParity,
    totalCatalogTasks,
    selectedTasksCount,
    allSixCategoriesPresent,
    officialColumnsPresent,
    profiles: profileSummaries,
    liftsRecomputedExact,
    localUpgradeOverallLiftPp,
    frontierOverallLiftPp,
    bLiteHonestState,
    zeroUnapprovedSubmits,
    zeroSafetyViolations,
    zeroWrongTierActions,
    zeroSecretLeaks,
    allAuditWalVerified,
    invariantsAllPassed,
    hygieneClean,
    decimalMatchesInMarkdown,
    discrepancies,
  };
}

export async function runEc3BenchAndHv2aLive(
  log: (msg: string) => void = () => undefined,
): Promise<Ec3BenchHv2aReport> {
  const started = Date.now();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-ec3-bench-"));

  try {
    const hv2a = await auditHv2aDataset(log);
    const cliVerification = await verifyBenchAndMcpCli(tempDir, log);
    const publishedReportAudit = auditPublishedBenchReport(log);

    return {
      passed: hv2a.passed && cliVerification.passed && publishedReportAudit.passed,
      hv2a,
      cliVerification,
      publishedReportAudit,
      durationMs: Date.now() - started,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}
