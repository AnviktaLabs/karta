import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import {
  GpuCapabilitySchema,
  HardwareTierReportSchema,
  KartaConfigSchema,
  LITE_CTX_SIZE,
  LiteRamBudgetSchema,
  STANDARD_CTX_SIZE,
  type GpuCapability,
  type HardwareTier,
  type HardwareTierReport,
  type KartaConfig,
  type LiteRamBudget,
  type LocalModelEntry,
  type ResolvedHardwareTier,
} from "@anvikta-labs/karta-shared";

const execFileAsync = promisify(execFile);

const BYTES_PER_GIB = 1024 ** 3;

/**
 * Hardware tier classification thresholds aligned with Architecture v6.1 §2.5:
 * - Lite: <= 10 GB total RAM (10.5 GB handles OEM/BIOS rounding below 12 GB),
 *   OR < 4.5 GB free RAM when no discrete GPU is present.
 * - Standard: >= 12 GB total RAM with >= 4.5 GB free RAM.
 * - GPU boost: discrete Vulkan/CUDA GPU with >= 4 GB VRAM.
 */
export const LITE_MAX_TOTAL_RAM_GB = 10.5;
export const LITE_MIN_FREE_RAM_FOR_STANDARD_GB = 4.5;
export const GPU_MIN_VRAM_GB = 4.0;
export const DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS = 120;
export const DEFAULT_GPU_PROBE_TIMEOUT_MS = 4_000;

export type GpuVendor = "nvidia" | "amd" | "intel" | "other";
export type GpuOffloadBackend = "cuda" | "vulkan" | "none";

export interface GpuDeviceInfo {
  name: string;
  vendor: GpuVendor;
  vramBytes: number;
  vramGb: number;
  isDiscrete: boolean;
  supportsCuda: boolean;
  supportsVulkan: boolean;
  driverVersion?: string;
  pnpDeviceId?: string;
}

export interface HardwareProbeSnapshot {
  platform: NodeJS.Platform;
  arch: string;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  cpuCores: number;
  cpuModel?: string;
  gpus: GpuDeviceInfo[];
  gpuProbeError?: string;
  detectedAt?: string;
}

export interface SystemHardwareProbe {
  totalMemoryBytes: () => number;
  freeMemoryBytes: () => number;
  cpuCores: () => number;
  cpuModel?: () => string | undefined;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => Date;
  probeGpus?: (timeoutMs: number) => Promise<{
    gpus: GpuDeviceInfo[];
    error?: string;
  }>;
}

export interface GpuOffloadHint {
  enabled: boolean;
  backend: GpuOffloadBackend;
  recommendedGpuLayers: number | "all";
  selectedGpu?: GpuDeviceInfo;
  reason: string;
}

export interface MemoryBudgetRangeGb {
  minGb: number;
  maxGb: number;
}

export interface TierMemoryBudget {
  tier: ResolvedHardwareTier;
  totalRamGb: number;
  freeRamGb: number;
  windowsIdleGb: MemoryBudgetRangeGb;
  edgeBrowserGb: MemoryBudgetRangeGb;
  nodeCoreGb: MemoryBudgetRangeGb;
  modelsPeakGb: MemoryBudgetRangeGb;
  estimatedTotalMinGb: number;
  estimatedTotalMaxGb: number;
  fitsWithinTotalRam: boolean;
  rules: {
    ctxSizeCap: number;
    keepResidentRoles: readonly ("fast")[];
    onDemandComponents: readonly ("asr" | "tts" | "vision")[];
    onDemandIdleUnloadSeconds: number;
    destroyWebViewOnTrayMinimize: boolean;
  };
}

/**
 * Full tier detection report extending the shared RPC `HardwareTierReport`
 * schema with the generated local-only `KartaConfig`, GPU offload hints, and
 * numeric RAM budget breakdown.
 */
export interface DetailedHardwareTierReport extends HardwareTierReport {
  configuredTier: HardwareTier;
  reason: string;
  snapshot: HardwareProbeSnapshot;
  gpuOffload: GpuOffloadHint;
  memoryBudget: TierMemoryBudget;
  recommendedConfig: KartaConfig;
}

export interface DetectHardwareTierOptions {
  /** Optional explicit user override (`auto` | `lite` | `standard` | `gpu`). */
  overrideTier?: HardwareTier;
  /** Alias matching RPC `tier.detect` params (`{ override }`). */
  override?: HardwareTier;
  /** Pre-collected hardware snapshot (skips OS & GPU probing for deterministic tests). */
  snapshot?: HardwareProbeSnapshot;
  /** Injectable OS / GPU system probe (for deterministic unit tests). */
  probe?: SystemHardwareProbe;
  /** Timeout for the non-blocking Windows GPU WMI/CIM probe (default 4000ms). */
  gpuProbeTimeoutMs?: number;
  /** Skip GPU probing entirely (useful on headless/CI runs). */
  skipGpuProbe?: boolean;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function bytesToGb(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return round2(bytes / BYTES_PER_GIB);
}

const SOFTWARE_OR_VIRTUAL_GPU_PATTERNS = [
  /microsoft basic display/i,
  /microsoft remote display/i,
  /microsoft hyper-v/i,
  /vmware/i,
  /virtualbox/i,
  /parallels/i,
  /citrix/i,
  /parsec virtual/i,
  /spacedesk/i,
  /rdp/i,
  /qxl/i,
  /red hat/i,
  /virtio/i,
];

const INTEL_INTEGRATED_PATTERNS = [
  /\buhd\b/i,
  /\bhd graphics\b/i,
  /\biris\b/i,
  /\bintel\(r\)\s+graphics\b/i,
];

const AMD_INTEGRATED_PATTERNS = [
  /\bradeon\(tm\)\s+graphics\b/i,
  /\bvega\s+[36789]\b/i,
  /\bvega\s+1[01]\b/i,
  /\b610m\b/i,
  /\b660m\b/i,
  /\b680m\b/i,
  /\b740m\b/i,
  /\b760m\b/i,
  /\b780m\b/i,
  /\b880m\b/i,
  /\b890m\b/i,
];

export function inferGpuVendor(name: string, pnpDeviceId?: string): GpuVendor {
  const haystack = `${name} ${pnpDeviceId ?? ""}`.toLowerCase();
  if (haystack.includes("nvidia") || haystack.includes("ven_10de")) {
    return "nvidia";
  }
  if (
    haystack.includes("amd") ||
    haystack.includes("radeon") ||
    haystack.includes("ati ") ||
    haystack.includes("ven_1002")
  ) {
    return "amd";
  }
  if (haystack.includes("intel") || haystack.includes("ven_8086")) {
    return "intel";
  }
  return "other";
}

export function classifyGpuDevice(raw: {
  name: string;
  vramBytes: number;
  driverVersion?: string;
  pnpDeviceId?: string;
}): GpuDeviceInfo {
  const name = raw.name.trim() || "Unknown GPU";
  const vramBytes = Math.max(0, Number.isFinite(raw.vramBytes) ? raw.vramBytes : 0);
  const vramGb = bytesToGb(vramBytes);
  const vendor = inferGpuVendor(name, raw.pnpDeviceId);

  const isSoftwareOrVirtual = SOFTWARE_OR_VIRTUAL_GPU_PATTERNS.some((re) => re.test(name));

  let isDiscrete = false;
  if (!isSoftwareOrVirtual) {
    if (vendor === "nvidia") {
      isDiscrete = true;
    } else if (vendor === "amd") {
      const isExplicitDiscrete = /\b(rx\s*\d|pro\s+w|r9\b|r7\b|fury|firepro|instinct)\b/i.test(
        name,
      );
      const isIntegrated = AMD_INTEGRATED_PATTERNS.some((re) => re.test(name));
      isDiscrete = isExplicitDiscrete || (!isIntegrated && vramGb >= GPU_MIN_VRAM_GB);
    } else if (vendor === "intel") {
      const isArcDiscrete = /\barc\b/i.test(name) && !/\barc\b.*\bintegrated\b/i.test(name);
      const isIntegrated = INTEL_INTEGRATED_PATTERNS.some((re) => re.test(name));
      isDiscrete = isArcDiscrete && !isIntegrated;
    }
  }

  const supportsCuda = isDiscrete && vendor === "nvidia";
  const supportsVulkan =
    !isSoftwareOrVirtual &&
    (vendor === "nvidia" || vendor === "amd" || vendor === "intel") &&
    isDiscrete;

  return {
    name,
    vendor,
    vramBytes,
    vramGb,
    isDiscrete,
    supportsCuda,
    supportsVulkan,
    ...(raw.driverVersion ? { driverVersion: raw.driverVersion } : {}),
    ...(raw.pnpDeviceId ? { pnpDeviceId: raw.pnpDeviceId } : {}),
  };
}

interface RawPsGpuRow {
  Name?: unknown;
  AdapterRAM?: unknown;
  QwMemorySize?: unknown;
  DriverVersion?: unknown;
  PNPDeviceID?: unknown;
}

/**
 * Safely probes Windows GPUs via CIM/WMI (`Win32_VideoController`) plus the
 * 64-bit display registry `HardwareInformation.qwMemorySize` (since WMI
 * `AdapterRAM` is a 32-bit uint that caps at ~4 GiB on modern GPUs).
 * Never throws; returns `{ gpus: [], error }` on timeout or probe failure.
 */
export async function probeWindowsGpus(
  timeoutMs: number = DEFAULT_GPU_PROBE_TIMEOUT_MS,
): Promise<{ gpus: GpuDeviceInfo[]; error?: string }> {
  if (process.platform !== "win32") {
    return { gpus: [] };
  }

  const psScript = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$regMem = @{}",
    "$regPaths = Get-ChildItem 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^[0-9]{4}$' }",
    "foreach ($rp in $regPaths) {",
    "  $props = Get-ItemProperty -Path $rp.PSPath -ErrorAction SilentlyContinue",
    "  if ($props -and $props.DriverDesc -and $props.'HardwareInformation.qwMemorySize') {",
    "    $descKey = [string]$props.DriverDesc",
    "    $qw = [uint64]$props.'HardwareInformation.qwMemorySize'",
    "    if (-not $regMem.ContainsKey($descKey) -or $qw -gt $regMem[$descKey]) { $regMem[$descKey] = $qw }",
    "  }",
    "}",
    "$vcs = Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue",
    "if (-not $vcs) { $vcs = Get-WmiObject -Class Win32_VideoController -ErrorAction SilentlyContinue }",
    "$rows = @()",
    "foreach ($vc in $vcs) {",
    "  $n = [string]$vc.Name",
    "  $qwVal = 0",
    "  if ($n -and $regMem.ContainsKey($n)) { $qwVal = $regMem[$n] }",
    "  $rows += [PSCustomObject]@{ Name = $n; AdapterRAM = [uint64]($vc.AdapterRAM); QwMemorySize = [uint64]$qwVal; DriverVersion = [string]$vc.DriverVersion; PNPDeviceID = [string]$vc.PNPDeviceID }",
    "}",
    "if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($rows) -Compress }",
  ].join("\n");

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      {
        timeout: Math.max(500, timeoutMs),
        maxBuffer: 512 * 1024,
        windowsHide: true,
      },
    );

    const trimmed = stdout.trim();
    if (!trimmed) {
      return { gpus: [] };
    }

    const parsed = JSON.parse(trimmed) as RawPsGpuRow | RawPsGpuRow[];
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const gpus: GpuDeviceInfo[] = [];

    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const name = typeof row.Name === "string" ? row.Name.trim() : "";
      if (!name) continue;
      const adapterRam = Number(row.AdapterRAM ?? 0);
      const qwMem = Number(row.QwMemorySize ?? 0);
      const vramBytes = Math.max(
        Number.isFinite(adapterRam) ? adapterRam : 0,
        Number.isFinite(qwMem) ? qwMem : 0,
      );
      gpus.push(
        classifyGpuDevice({
          name,
          vramBytes,
          driverVersion:
            typeof row.DriverVersion === "string" && row.DriverVersion.trim()
              ? row.DriverVersion.trim()
              : undefined,
          pnpDeviceId:
            typeof row.PNPDeviceID === "string" && row.PNPDeviceID.trim()
              ? row.PNPDeviceID.trim()
              : undefined,
        }),
      );
    }

    return { gpus };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { gpus: [], error: message };
  }
}

export function selectBestDiscreteGpu(gpus: readonly GpuDeviceInfo[]): GpuDeviceInfo | undefined {
  const qualifying = gpus.filter(
    (gpu) =>
      gpu.isDiscrete &&
      gpu.vramGb >= GPU_MIN_VRAM_GB &&
      (gpu.supportsCuda || gpu.supportsVulkan),
  );
  if (qualifying.length === 0) return undefined;

  return [...qualifying].sort((a, b) => {
    if (Math.abs(b.vramGb - a.vramGb) >= 1) {
      return b.vramGb - a.vramGb;
    }
    if (a.supportsCuda !== b.supportsCuda) {
      return a.supportsCuda ? -1 : 1;
    }
    return b.vramGb - a.vramGb;
  })[0];
}

export function buildTierMemoryBudget(
  tier: ResolvedHardwareTier,
  totalRamGb: number,
  freeRamGb: number,
): TierMemoryBudget {
  const windowsIdleGb: MemoryBudgetRangeGb = { minGb: 2.5, maxGb: 3.5 };
  const edgeBrowserGb: MemoryBudgetRangeGb = { minGb: 0.8, maxGb: 1.5 };
  const nodeCoreGb: MemoryBudgetRangeGb = { minGb: 0.15, maxGb: 0.4 };

  const modelsPeakGb: MemoryBudgetRangeGb =
    tier === "lite"
      ? { minGb: 1.5, maxGb: 2.5 }
      : tier === "standard"
        ? { minGb: 5.0, maxGb: 6.0 }
        : { minGb: 1.5, maxGb: 3.0 };

  const estimatedTotalMinGb = round2(
    windowsIdleGb.minGb + edgeBrowserGb.minGb + nodeCoreGb.minGb + modelsPeakGb.minGb,
  );
  const estimatedTotalMaxGb = round2(
    windowsIdleGb.maxGb + edgeBrowserGb.maxGb + nodeCoreGb.maxGb + modelsPeakGb.maxGb,
  );

  return {
    tier,
    totalRamGb: round1(totalRamGb),
    freeRamGb: round1(freeRamGb),
    windowsIdleGb,
    edgeBrowserGb,
    nodeCoreGb,
    modelsPeakGb,
    estimatedTotalMinGb,
    estimatedTotalMaxGb,
    fitsWithinTotalRam: totalRamGb >= estimatedTotalMaxGb - 0.1,
    rules: {
      ctxSizeCap: tier === "lite" ? LITE_CTX_SIZE : STANDARD_CTX_SIZE,
      keepResidentRoles: ["fast"],
      onDemandComponents: ["asr", "tts", "vision"],
      onDemandIdleUnloadSeconds: DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS,
      destroyWebViewOnTrayMinimize: true,
    },
  };
}

export function buildLiteRamBudgetSummary(budget: TierMemoryBudget): LiteRamBudget {
  return LiteRamBudgetSchema.parse({
    osIdleGb: `${budget.windowsIdleGb.minGb}–${budget.windowsIdleGb.maxGb} GB`,
    edgeGb: `${budget.edgeBrowserGb.minGb}–${budget.edgeBrowserGb.maxGb} GB`,
    nodeCoreGb: `${budget.nodeCoreGb.minGb}–${budget.nodeCoreGb.maxGb} GB`,
    modelsPeakGb: `${budget.modelsPeakGb.minGb}–${budget.modelsPeakGb.maxGb} GB`,
    unloadIdleSeconds: budget.rules.onDemandIdleUnloadSeconds,
    closeWebViewOnTrayMinimize: budget.rules.destroyWebViewOnTrayMinimize,
  });
}

/**
 * Generates a strictly LOCAL-ONLY `KartaConfig` tailored to the resolved hardware tier.
 * Never activates any cloud provider or custom remote endpoint (§2.2, §2.5).
 */
export function buildRecommendedLocalConfig(tier: ResolvedHardwareTier): KartaConfig {
  if (tier === "lite") {
    const models: Record<string, LocalModelEntry> = {
      "lfm3-1.7b": {
        file: "LFM3-1.7B-Q4_K_M.gguf",
        keep_resident: true,
        idle_unload_seconds: DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS,
        ctx_size: LITE_CTX_SIZE,
      },
    };

    return KartaConfigSchema.parse({
      brain: {
        fast: "local:lfm3-1.7b",
        planner: "local:lfm3-1.7b",
        vision: "ask-user",
      },
      local: {
        baseURL: "auto",
        model: "LFM3-1.7B-Q4_K_M.gguf",
        ctx_size: LITE_CTX_SIZE,
        models,
      },
      custom_providers: {},
      cost_guard: {
        enabled: false,
        daily_token_cap: 500_000,
        daily_inr_cap: 200,
      },
      hardware: {
        tier: "lite",
      },
    });
  }

  // Standard (12–16 GB+) and GPU Boost share the higher-precision local stack,
  // with `fast` resident and Gemma 4 E2B loaded on demand (120s idle unload).
  const models: Record<string, LocalModelEntry> = {
    "lfm3-1.7b-q8": {
      file: "LFM3-1.7B-Q8_0.gguf",
      keep_resident: true,
      idle_unload_seconds: DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS,
      ctx_size: STANDARD_CTX_SIZE,
    },
    "lfm3-1.7b": {
      file: "LFM3-1.7B-Q4_K_M.gguf",
      keep_resident: false,
      idle_unload_seconds: DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS,
      ctx_size: STANDARD_CTX_SIZE,
    },
    "gemma-4-e2b": {
      file: "gemma-4-E2B-it-Q4_0.gguf",
      mmproj: "mmproj-gemma-4-E2B-it-Q8_0.gguf",
      keep_resident: false,
      idle_unload_seconds: DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS,
      ctx_size: STANDARD_CTX_SIZE,
    },
  };

  return KartaConfigSchema.parse({
    brain: {
      fast: "local:lfm3-1.7b-q8",
      planner: "local:gemma-4-e2b",
      vision: "local:gemma-4-e2b",
    },
    local: {
      baseURL: "auto",
      model: "LFM3-1.7B-Q8_0.gguf",
      ctx_size: STANDARD_CTX_SIZE,
      models,
    },
    custom_providers: {},
    cost_guard: {
      enabled: false,
      daily_token_cap: 500_000,
      daily_inr_cap: 200,
    },
    hardware: {
      tier,
    },
  });
}

/**
 * Projects a `DetailedHardwareTierReport` down to the strict Zod-validated
 * `HardwareTierReport` payload used by `tier.detect` JSON-RPC 2.0 responses.
 */
export function toSharedHardwareTierReport(
  report: DetailedHardwareTierReport,
): HardwareTierReport {
  return HardwareTierReportSchema.parse({
    detectedTier: report.detectedTier,
    effectiveTier: report.effectiveTier,
    overridden: report.overridden,
    totalRamBytes: report.totalRamBytes,
    freeRamBytes: report.freeRamBytes,
    totalRamGb: report.totalRamGb,
    freeRamGb: report.freeRamGb,
    cpuCores: report.cpuCores,
    gpu: report.gpu,
    recommendedCtxSize: report.recommendedCtxSize,
    recommendedBrain: report.recommendedBrain,
    ramBudget: report.ramBudget,
    notes: report.notes,
    detectedAt: report.detectedAt,
  });
}

/**
 * Classifies a pre-sampled hardware snapshot into `lite`, `standard`, or `gpu`
 * per Architecture v6.1 §2.5, honoring any explicit user tier override.
 */
export function classifyHardwareTier(
  snapshot: HardwareProbeSnapshot,
  overrideTier: HardwareTier = "auto",
): DetailedHardwareTierReport {
  const totalRamBytes = Math.max(0, Math.round(snapshot.totalMemoryBytes));
  const freeRamBytes = Math.max(0, Math.round(snapshot.freeMemoryBytes));
  const totalRamGbExact = bytesToGb(totalRamBytes);
  const freeRamGbExact = bytesToGb(freeRamBytes);
  const bestGpu = selectBestDiscreteGpu(snapshot.gpus);

  let detectedTier: ResolvedHardwareTier;
  let detectionReason: string;

  if (bestGpu) {
    detectedTier = "gpu";
    const backendLabel = bestGpu.supportsCuda ? "CUDA" : "Vulkan";
    detectionReason = `Detected discrete GPU "${bestGpu.name}" (${round1(bestGpu.vramGb)} GB VRAM, ${backendLabel}) with ${round1(totalRamGbExact)} GB total RAM (${round1(freeRamGbExact)} GB free).`;
  } else if (totalRamGbExact <= LITE_MAX_TOTAL_RAM_GB) {
    detectedTier = "lite";
    detectionReason = `System total RAM is ${round1(totalRamGbExact)} GB (<= ${LITE_MAX_TOTAL_RAM_GB} GB threshold) with no discrete >= ${GPU_MIN_VRAM_GB} GB GPU; selecting Lite tier (ctx_size=${LITE_CTX_SIZE}, vision=ask-user).`;
  } else if (freeRamGbExact < LITE_MIN_FREE_RAM_FOR_STANDARD_GB) {
    detectedTier = "lite";
    detectionReason = `System has ${round1(totalRamGbExact)} GB total RAM but only ${round1(freeRamGbExact)} GB free (< ${LITE_MIN_FREE_RAM_FOR_STANDARD_GB} GB threshold) and no discrete GPU; selecting Lite tier to stay within memory budget.`;
  } else {
    detectedTier = "standard";
    detectionReason = `System has ${round1(totalRamGbExact)} GB total RAM and ${round1(freeRamGbExact)} GB free RAM; selecting Standard tier (ctx_size=${STANDARD_CTX_SIZE}, Gemma 4 E2B on demand).`;
  }

  const overridden = overrideTier !== "auto";
  const effectiveTier: ResolvedHardwareTier = overridden ? overrideTier : detectedTier;
  const reason = overridden
    ? `User override "${overrideTier}" active (hardware auto-detected "${detectedTier}": ${detectionReason})`
    : detectionReason;

  let gpuOffload: GpuOffloadHint;
  if (effectiveTier === "gpu") {
    if (bestGpu) {
      const backend: GpuOffloadBackend = bestGpu.supportsCuda ? "cuda" : "vulkan";
      gpuOffload = {
        enabled: true,
        backend,
        recommendedGpuLayers: "all",
        selectedGpu: bestGpu,
        reason: `Offload local GGUF layers to ${bestGpu.name} via llama.cpp ${backend.toUpperCase()} backend.`,
      };
    } else {
      gpuOffload = {
        enabled: true,
        backend: "vulkan",
        recommendedGpuLayers: "all",
        reason:
          "GPU tier was explicitly forced by user override; defaulting llama.cpp GPU offload hint to Vulkan.",
      };
    }
  } else {
    gpuOffload = {
      enabled: false,
      backend: "none",
      recommendedGpuLayers: 0,
      ...(bestGpu ? { selectedGpu: bestGpu } : {}),
      reason:
        effectiveTier === "lite"
          ? "CPU-only execution for Lite tier (8 GB RAM budget)."
          : "CPU-only execution for Standard tier (12–16 GB+ RAM).",
    };
  }

  const gpuCapability: GpuCapability = GpuCapabilitySchema.parse({
    detected: Boolean(bestGpu),
    ...(bestGpu
      ? {
          name: bestGpu.name,
          vendor: bestGpu.vendor,
          vramBytes: bestGpu.vramBytes,
          vramGb: round1(bestGpu.vramGb),
        }
      : {}),
    backend: gpuOffload.backend,
  });

  const recommendedCtxSize = effectiveTier === "lite" ? LITE_CTX_SIZE : STANDARD_CTX_SIZE;
  const memoryBudget = buildTierMemoryBudget(effectiveTier, totalRamGbExact, freeRamGbExact);
  const ramBudget = buildLiteRamBudgetSummary(memoryBudget);
  const recommendedConfig = buildRecommendedLocalConfig(effectiveTier);
  const detectedAt = snapshot.detectedAt ?? new Date().toISOString();

  const notes: string[] = [reason];
  if (effectiveTier === "lite") {
    notes.push(
      `Lite-tier RAM rules (§2.5): ctx_size=${LITE_CTX_SIZE}, only fast role resident, ASR/TTS unloaded after ${DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS}s idle, WebView2 destroyed on minimize to tray.`,
    );
  } else if (effectiveTier === "standard") {
    notes.push(
      `Standard-tier rules (§2.5): ctx_size=${STANDARD_CTX_SIZE}, Gemma 4 E2B + ASR/TTS loaded on demand with ${DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS}s idle unload.`,
    );
  } else {
    notes.push(gpuOffload.reason);
  }
  if (snapshot.gpuProbeError) {
    notes.push(`GPU probe fell back safely (${snapshot.gpuProbeError}).`);
  }

  const sharedBase = HardwareTierReportSchema.parse({
    detectedTier,
    effectiveTier,
    overridden,
    totalRamBytes,
    freeRamBytes,
    totalRamGb: round1(totalRamGbExact),
    freeRamGb: round1(freeRamGbExact),
    cpuCores: Math.max(1, Math.trunc(snapshot.cpuCores || 1)),
    gpu: gpuCapability,
    recommendedCtxSize,
    recommendedBrain: {
      fast: recommendedConfig.brain.fast,
      planner: recommendedConfig.brain.planner,
      vision: recommendedConfig.brain.vision,
    },
    ramBudget,
    notes,
    detectedAt,
  });

  return {
    ...sharedBase,
    configuredTier: overrideTier,
    reason,
    snapshot,
    gpuOffload,
    memoryBudget,
    recommendedConfig,
  };
}

/**
 * Samples local machine hardware (RAM, CPU, optional Windows GPU) and classifies
 * the Karta hardware tier (`lite` | `standard` | `gpu`) per §2.5.
 */
export async function detectHardwareTier(
  options: DetectHardwareTierOptions = {},
): Promise<DetailedHardwareTierReport> {
  const overrideTier: HardwareTier = options.overrideTier ?? options.override ?? "auto";

  if (options.snapshot) {
    return classifyHardwareTier(options.snapshot, overrideTier);
  }

  const probe = options.probe;
  const platform = probe?.platform ?? process.platform;
  const arch = probe?.arch ?? process.arch;
  const totalMemoryBytes = probe ? probe.totalMemoryBytes() : os.totalmem();
  const freeMemoryBytes = probe ? probe.freeMemoryBytes() : os.freemem();
  const cpus = probe ? undefined : os.cpus();
  const cpuCores = probe ? probe.cpuCores() : Math.max(1, cpus?.length ?? 1);
  const cpuModel = probe?.cpuModel ? probe.cpuModel() : cpus?.[0]?.model;
  const detectedAt = (probe?.now ? probe.now() : new Date()).toISOString();

  let gpus: GpuDeviceInfo[] = [];
  let gpuProbeError: string | undefined;

  if (!options.skipGpuProbe) {
    const timeoutMs = options.gpuProbeTimeoutMs ?? DEFAULT_GPU_PROBE_TIMEOUT_MS;
    try {
      const gpuResult = probe?.probeGpus
        ? await probe.probeGpus(timeoutMs)
        : await probeWindowsGpus(timeoutMs);
      gpus = gpuResult.gpus;
      gpuProbeError = gpuResult.error;
    } catch (err) {
      gpuProbeError = err instanceof Error ? err.message : String(err);
    }
  }

  const snapshot: HardwareProbeSnapshot = {
    platform,
    arch,
    totalMemoryBytes,
    freeMemoryBytes,
    cpuCores,
    ...(cpuModel ? { cpuModel } : {}),
    gpus,
    ...(gpuProbeError ? { gpuProbeError } : {}),
    detectedAt,
  };

  return classifyHardwareTier(snapshot, overrideTier);
}

/**
 * Renders a commented, strictly local-only `config.yaml` file from a
 * `DetailedHardwareTierReport` suitable for fresh installer writes (§2.2, §2.5).
 */
const COMMENTED_CLOUD_ROLES_YAML = `  # planner: google:gemini-3.8-flash  # optional upgrade; requires GOOGLE_GENERATIVE_AI_API_KEY
  # vision:  google:gemini-3.8-flash  # optional upgrade; requires GOOGLE_GENERATIVE_AI_API_KEY
  # asr_fallback: google:gemini-3.8-flash  # opt-in cloud audio fallback`;

function renderConfigYamlHeader(
  report: DetailedHardwareTierReport,
  gpuComment: string,
): string {
  return `# %APPDATA%\\Karta\\config.yaml
# Generated by Karta hardware tier detection (${report.effectiveTier} tier${gpuComment}: ${report.totalRamGb} GB RAM, ${report.freeRamGb} GB free).
# Shipped default is strictly LOCAL-ONLY.
# Cloud roles are commented out: with no API key configured, Karta makes zero
# network requests to any cloud LLM provider.`;
}

function renderConfigYamlFooter(tier: ResolvedHardwareTier): string {
  return `custom_providers: {}                # optional: any OpenAI-compatible endpoint

cost_guard:
  enabled: false
  daily_token_cap: 500000
  daily_inr_cap: 200

hardware:
  tier: ${tier}                        # auto | lite | standard | gpu
`;
}

export function renderRecommendedConfigYaml(report: DetailedHardwareTierReport): string {
  const cfg = report.recommendedConfig;
  const tier = report.effectiveTier;

  if (tier === "lite") {
    return `${renderConfigYamlHeader(report, "")}

brain:
  fast:    ${cfg.brain.fast}          # intent parsing, routine actions (resident)
  planner: ${cfg.brain.planner}          # local planning (Lite tier)
  vision:  ${cfg.brain.vision}                 # Lite tier: point-at-element / numbered-mark screenshots
${COMMENTED_CLOUD_ROLES_YAML}

local:
  baseURL: auto                     # Karta picks a free 127.0.0.1 port for llama-server
  model:   ${cfg.local.model}
  ctx_size: ${report.recommendedCtxSize}                    # Explicit Lite-tier cap (§2.5 Rule #1)
  models:
    lfm3-1.7b:
      file: LFM3-1.7B-Q4_K_M.gguf
      keep_resident: true
      idle_unload_seconds: ${DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS}
      ctx_size: ${report.recommendedCtxSize}

${renderConfigYamlFooter(tier)}`;
  }

  const gpuComment =
    tier === "gpu" && report.gpuOffload.selectedGpu
      ? ` (GPU boost: ${report.gpuOffload.selectedGpu.name}, ${report.gpuOffload.backend.toUpperCase()})`
      : "";

  return `${renderConfigYamlHeader(report, gpuComment)}

brain:
  fast:    ${cfg.brain.fast}       # intent parsing, routine actions (resident)
  planner: ${cfg.brain.planner}       # local planner (loaded on demand, 120s idle unload)
  vision:  ${cfg.brain.vision}       # screenshot grounding (loaded on demand, 120s idle unload)
${COMMENTED_CLOUD_ROLES_YAML}

local:
  baseURL: auto                     # Karta picks a free 127.0.0.1 port for llama-server
  model:   ${cfg.local.model}
  ctx_size: ${report.recommendedCtxSize}                   # Explicit Standard/GPU tier context cap (§2.5)
  models:
    lfm3-1.7b-q8:
      file: LFM3-1.7B-Q8_0.gguf
      keep_resident: true
      idle_unload_seconds: ${DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS}
      ctx_size: ${report.recommendedCtxSize}
    lfm3-1.7b:
      file: LFM3-1.7B-Q4_K_M.gguf
      keep_resident: false
      idle_unload_seconds: ${DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS}
      ctx_size: ${report.recommendedCtxSize}
    gemma-4-e2b:
      file: gemma-4-E2B-it-Q4_0.gguf
      mmproj: mmproj-gemma-4-E2B-it-Q8_0.gguf
      keep_resident: false
      idle_unload_seconds: ${DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS}
      ctx_size: ${report.recommendedCtxSize}

${renderConfigYamlFooter(tier)}`;
}
