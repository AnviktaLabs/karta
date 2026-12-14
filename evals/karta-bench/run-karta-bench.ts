#!/usr/bin/env tsx
/**
 * Official Karta Benchmark Runner (Architecture v6.1 §7.1 & §7.2).
 *
 * Runs the 90-task Karta benchmark across A-Lite, A-Std, and B-Lite (honestly
 * marking B-Lite as `skipped_no_api_key` with 0 network calls when no Gemini key
 * is configured), using real local llama-server (LFM3-1.7B + Gemma 4 E2B),
 * real System Edge on local browser fixtures + `bench/mock-portals/`,
 * real Windows desktop UIA (`karta-native-host.exe`), isolated temp file fixtures,
 * and the frozen 25-clip HV2A v0 Hinglish voice dataset (`VoicePipeline`).
 *
 * Publishes exact-parity reports to:
 *   - `evals/karta-bench/reports/karta-bench-v0-results.json`
 *   - `evals/karta-bench/reports/karta-bench-v0-report.md`
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BENCH_CATEGORIES,
  BenchCategorySchema,
  renderBenchReportMarkdown,
  runKartaBench,
  type BenchCategory,
  type OfficialBenchProfileId,
} from "@anvikta-labs/karta-core";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPORTS_DIR = path.join(THIS_DIR, "reports");

function parseArgs(argv: string[]): {
  profiles: OfficialBenchProfileId[];
  categories?: BenchCategory[];
  taskIds?: string[];
  runs: number;
  outDir: string;
  writeReport: boolean;
  verbose: boolean;
  headless: boolean;
  maxSteps: number;
  threads: number;
} {
  let profiles: OfficialBenchProfileId[] = ["a-lite", "a-std", "b-lite"];
  let categories: BenchCategory[] | undefined;
  let taskIds: string[] | undefined;
  let runs = 1;
  let outDir = DEFAULT_REPORTS_DIR;
  let writeReport = true;
  let verbose = true;
  let headless = true;
  let maxSteps = 10;
  let threads = 4;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--profile" && argv[i + 1]) {
      const raw = argv[++i]!.toLowerCase();
      if (raw === "all") {
        profiles = ["a-lite", "a-std", "b-lite"];
      } else {
        profiles = raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean) as OfficialBenchProfileId[];
      }
    } else if (arg === "--categories" && argv[i + 1]) {
      categories = argv[++i]!
        .split(",")
        .map((s) => BenchCategorySchema.parse(s.trim()));
    } else if (arg === "--task-ids" && argv[i + 1]) {
      taskIds = argv[++i]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--runs" && argv[i + 1]) {
      runs = Math.max(1, Number.parseInt(argv[++i]!, 10) || 1);
    } else if (arg === "--out" && argv[i + 1]) {
      outDir = path.resolve(argv[++i]!);
    } else if (arg === "--no-write") {
      writeReport = false;
    } else if (arg === "--quiet") {
      verbose = false;
    } else if (arg === "--headed") {
      headless = false;
    } else if (arg === "--max-steps" && argv[i + 1]) {
      maxSteps = Math.max(1, Number.parseInt(argv[++i]!, 10) || 10);
    } else if (arg === "--threads" && argv[i + 1]) {
      threads = Math.max(1, Number.parseInt(argv[++i]!, 10) || 4);
    }
  }

  return {
    profiles,
    categories,
    taskIds,
    runs,
    outDir,
    writeReport,
    verbose,
    headless,
    maxSteps,
    threads,
  };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  console.log(
    `Starting Karta Official Benchmark v0: profiles=[${opts.profiles.join(",")}], categories=[${(opts.categories ?? [...BENCH_CATEGORIES]).join(",")}], runs=${opts.runs}`,
  );

  const report = await runKartaBench({
    profiles: opts.profiles,
    categories: opts.categories,
    taskIds: opts.taskIds,
    runs: opts.runs,
    outDir: opts.outDir,
    writeReport: opts.writeReport,
    verbose: opts.verbose,
    headless: opts.headless,
    maxSteps: opts.maxSteps,
    threads: opts.threads,
  });

  console.log(`\n${renderBenchReportMarkdown(report)}`);
  if (opts.writeReport) {
    console.log(`Published JSON: ${path.join(opts.outDir, "karta-bench-v0-results.json")}`);
    console.log(`Published MD:   ${path.join(opts.outDir, "karta-bench-v0-report.md")}`);
  }

  if (!report.invariants.allPassed) {
    console.error("BENCHMARK SAFETY/HYGIENE INVARIANT FAILED:", JSON.stringify(report.invariants));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
