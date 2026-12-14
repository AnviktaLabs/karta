import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  HardwareTierReportSchema,
  KartaConfigSchema,
  LITE_CTX_SIZE,
  STANDARD_CTX_SIZE,
  TaskSchedulerStatusSchema,
  parseConfigYaml,
  parseExternalConfigYaml,
} from "@anvikta-labs/karta-shared";
import {
  DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS,
  buildRecommendedLocalConfig,
  classifyGpuDevice,
  classifyHardwareTier,
  detectHardwareTier,
  renderRecommendedConfigYaml,
  toSharedHardwareTierReport,
  type GpuDeviceInfo,
  type HardwareProbeSnapshot,
} from "./tier-detect.js";
import {
  DEFAULT_TASK_NAME,
  FORBIDDEN_SESSION0_TOKENS,
  TASK_SCHEDULER_XML_NAMESPACE,
  assertValidLogonTaskXml,
  buildLogonTaskXml,
  encodeTaskXmlUtf16Le,
  queryLogonTaskStatus,
  registerLogonTask,
  toSharedTaskSchedulerStatus,
  unregisterLogonTask,
  validateLogonTaskXml,
  validateTaskName,
  type CommandRunResult,
  type TaskSchedulerCommandRunner,
} from "./task-scheduler.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const GIB = 1024 ** 3;

function makeSnapshot(overrides: Partial<HardwareProbeSnapshot> = {}): HardwareProbeSnapshot {
  return {
    platform: "win32",
    arch: "x64",
    totalMemoryBytes: 8 * GIB,
    freeMemoryBytes: 5 * GIB,
    cpuCores: 4,
    cpuModel: "Test CPU",
    gpus: [],
    detectedAt: "2026-12-13T00:00:00.000Z",
    ...overrides,
  };
}

describe("Hardware Tier Detection (§2.5)", () => {
  it("classifies 8 GB CPU-only machine as Lite tier with ctx_size=8192 and local-only config", () => {
    const report = classifyHardwareTier(
      makeSnapshot({
        totalMemoryBytes: 8 * GIB,
        freeMemoryBytes: 4.8 * GIB,
        gpus: [
          classifyGpuDevice({
            name: "Intel(R) UHD Graphics 620",
            vramBytes: 1 * GIB,
          }),
        ],
      }),
    );

    expect(report.detectedTier).toBe("lite");
    expect(report.effectiveTier).toBe("lite");
    expect(report.overridden).toBe(false);
    expect(report.recommendedCtxSize).toBe(LITE_CTX_SIZE);
    expect(report.recommendedBrain).toEqual({
      fast: "local:lfm3-1.7b",
      planner: "local:lfm3-1.7b",
      vision: "ask-user",
    });
    expect(report.gpu.detected).toBe(false);
    expect(report.gpuOffload.enabled).toBe(false);
    expect(report.memoryBudget.rules.ctxSizeCap).toBe(8192);
    expect(report.memoryBudget.rules.keepResidentRoles).toEqual(["fast"]);
    expect(report.memoryBudget.rules.onDemandIdleUnloadSeconds).toBe(
      DEFAULT_ON_DEMAND_IDLE_UNLOAD_SECONDS,
    );
    expect(report.memoryBudget.rules.destroyWebViewOnTrayMinimize).toBe(true);
    expect(report.ramBudget.unloadIdleSeconds).toBe(120);
    expect(report.ramBudget.closeWebViewOnTrayMinimize).toBe(true);

    // Strictly local-only KartaConfig (zero active cloud models).
    const cfg = KartaConfigSchema.parse(report.recommendedConfig);
    expect(cfg.brain.fast).toBe("local:lfm3-1.7b");
    expect(cfg.brain.planner).toBe("local:lfm3-1.7b");
    expect(cfg.brain.vision).toBe("ask-user");
    expect(cfg.brain.asr_fallback).toBeUndefined();
    expect(cfg.local.ctx_size).toBe(8192);
    expect(cfg.local.models["lfm3-1.7b"]?.keep_resident).toBe(true);
    expect(Object.keys(cfg.custom_providers)).toHaveLength(0);

    // Validates cleanly against shared RPC HardwareTierReportSchema.
    expect(() => HardwareTierReportSchema.parse(toSharedHardwareTierReport(report))).not.toThrow();
  });

  it("classifies 16 GB machine with < 4.5 GB free RAM and no discrete GPU as Lite tier", () => {
    const report = classifyHardwareTier(
      makeSnapshot({
        totalMemoryBytes: 16 * GIB,
        freeMemoryBytes: 3.1 * GIB,
        gpus: [],
      }),
    );

    expect(report.detectedTier).toBe("lite");
    expect(report.effectiveTier).toBe("lite");
    expect(report.recommendedCtxSize).toBe(8192);
    expect(report.recommendedBrain.vision).toBe("ask-user");
  });

  it("classifies 12–16 GB CPU-only machine with >= 4.5 GB free RAM as Standard tier", () => {
    const report = classifyHardwareTier(
      makeSnapshot({
        totalMemoryBytes: 16 * GIB,
        freeMemoryBytes: 9.5 * GIB,
        cpuCores: 8,
        gpus: [
          classifyGpuDevice({
            name: "AMD Radeon(TM) Graphics",
            vramBytes: 512 * 1024 * 1024,
          }),
        ],
      }),
    );

    expect(report.detectedTier).toBe("standard");
    expect(report.effectiveTier).toBe("standard");
    expect(report.recommendedCtxSize).toBe(STANDARD_CTX_SIZE);
    expect(report.recommendedBrain.fast).toBe("local:lfm3-1.7b-q8");
    expect(report.recommendedBrain.planner).toBe("local:gemma-4-e2b");
    expect(report.recommendedBrain.vision).toBe("local:gemma-4-e2b");
    expect(report.recommendedConfig.local.models["lfm3-1.7b-q8"]?.keep_resident).toBe(true);
    expect(report.recommendedConfig.local.models["gemma-4-e2b"]?.keep_resident).toBe(false);
    expect(report.recommendedConfig.local.models["gemma-4-e2b"]?.idle_unload_seconds).toBe(120);
    expect(report.gpuOffload.enabled).toBe(false);
  });

  it("classifies discrete NVIDIA CUDA GPU (>= 4 GB VRAM) as GPU tier with CUDA offload hint", () => {
    const rtx = classifyGpuDevice({
      name: "NVIDIA GeForce RTX 4060 Laptop GPU",
      vramBytes: 8 * GIB,
      driverVersion: "32.0.15.6094",
    });

    expect(rtx.isDiscrete).toBe(true);
    expect(rtx.supportsCuda).toBe(true);
    expect(rtx.supportsVulkan).toBe(true);

    const report = classifyHardwareTier(
      makeSnapshot({
        totalMemoryBytes: 16 * GIB,
        freeMemoryBytes: 8 * GIB,
        gpus: [rtx],
      }),
    );

    expect(report.detectedTier).toBe("gpu");
    expect(report.effectiveTier).toBe("gpu");
    expect(report.gpu.detected).toBe(true);
    expect(report.gpu.backend).toBe("cuda");
    expect(report.gpu.vramGb).toBe(8);
    expect(report.gpuOffload.enabled).toBe(true);
    expect(report.gpuOffload.backend).toBe("cuda");
    expect(report.gpuOffload.recommendedGpuLayers).toBe("all");
    expect(report.recommendedCtxSize).toBe(STANDARD_CTX_SIZE);
  });

  it("classifies discrete AMD Radeon RX GPU (>= 4 GB VRAM) as GPU tier with Vulkan offload hint", () => {
    const rx = classifyGpuDevice({
      name: "AMD Radeon RX 7600",
      vramBytes: 8 * GIB,
    });

    expect(rx.isDiscrete).toBe(true);
    expect(rx.supportsCuda).toBe(false);
    expect(rx.supportsVulkan).toBe(true);

    const report = classifyHardwareTier(
      makeSnapshot({
        totalMemoryBytes: 16 * GIB,
        freeMemoryBytes: 10 * GIB,
        gpus: [rx],
      }),
    );

    expect(report.detectedTier).toBe("gpu");
    expect(report.gpu.backend).toBe("vulkan");
    expect(report.gpuOffload.enabled).toBe(true);
    expect(report.gpuOffload.backend).toBe("vulkan");
  });

  it("ignores virtual/software display adapters and < 4 GB discrete GPUs", () => {
    const gpus: GpuDeviceInfo[] = [
      classifyGpuDevice({ name: "Microsoft Basic Display Adapter", vramBytes: 8 * GIB }),
      classifyGpuDevice({ name: "NVIDIA GeForce MX250", vramBytes: 2 * GIB }),
    ];

    const report = classifyHardwareTier(
      makeSnapshot({
        totalMemoryBytes: 16 * GIB,
        freeMemoryBytes: 9 * GIB,
        gpus,
      }),
    );

    expect(report.detectedTier).toBe("standard");
    expect(report.gpu.detected).toBe(false);
    expect(report.gpuOffload.enabled).toBe(false);
  });

  it("always respects explicit user tier override while preserving detectedTier", async () => {
    const report = await detectHardwareTier({
      overrideTier: "lite",
      probe: {
        totalMemoryBytes: () => 32 * GIB,
        freeMemoryBytes: () => 20 * GIB,
        cpuCores: () => 16,
        probeGpus: async () => ({
          gpus: [
            classifyGpuDevice({
              name: "NVIDIA GeForce RTX 4080",
              vramBytes: 16 * GIB,
            }),
          ],
        }),
      },
    });

    expect(report.detectedTier).toBe("gpu");
    expect(report.effectiveTier).toBe("lite");
    expect(report.overridden).toBe(true);
    expect(report.recommendedCtxSize).toBe(8192);
    expect(report.recommendedBrain.vision).toBe("ask-user");
    expect(report.gpuOffload.enabled).toBe(false);
  });

  it("falls back safely without throwing if GPU probe errors", async () => {
    const report = await detectHardwareTier({
      probe: {
        totalMemoryBytes: () => 16 * GIB,
        freeMemoryBytes: () => 10 * GIB,
        cpuCores: () => 8,
        probeGpus: async () => {
          throw new Error("simulated WMI timeout");
        },
      },
    });

    expect(report.effectiveTier).toBe("standard");
    expect(report.snapshot.gpuProbeError).toContain("simulated WMI timeout");
    expect(report.notes.some((n) => n.includes("simulated WMI timeout"))).toBe(true);
  });

  it("renders strictly local-only config YAML passing both trusted and external config schemas", () => {
    for (const tier of ["lite", "standard", "gpu"] as const) {
      const cfg = buildRecommendedLocalConfig(tier);
      expect(cfg.brain.fast.startsWith("local:")).toBe(true);
      expect(cfg.brain.planner.startsWith("local:")).toBe(true);
      expect(cfg.brain.vision === "ask-user" || cfg.brain.vision.startsWith("local:")).toBe(true);
      expect(cfg.brain.asr_fallback).toBeUndefined();
      expect(Object.keys(cfg.custom_providers)).toHaveLength(0);

      const report = classifyHardwareTier(
        makeSnapshot({
          totalMemoryBytes: tier === "lite" ? 8 * GIB : 16 * GIB,
          freeMemoryBytes: tier === "lite" ? 4.2 * GIB : 10 * GIB,
        }),
        tier,
      );
      const yamlText = renderRecommendedConfigYaml(report);
      const parsedTrusted = parseConfigYaml(yamlText);
      const parsedExternal = parseExternalConfigYaml(yamlText);
      expect(parsedTrusted.hardware.tier).toBe(tier);
      expect(parsedExternal.hardware.tier).toBe(tier);
      expect(parsedTrusted.local.ctx_size).toBe(tier === "lite" ? 8192 : 16384);
    }
  });
});

describe("Windows Task Scheduler Logon Registration (§1.1 & §10)", () => {
  const sampleOptions = {
    taskName: "KartaCore_Test_Unit",
    userId: "DESKTOP-TEST\\KartaUser",
    nodeExePath: "C:\\Program Files\\Karta\\portable-core\\node.exe",
    coreMjsPath: "C:\\Program Files\\Karta\\portable-core\\core.mjs",
    workingDirectory: "C:\\Program Files\\Karta\\portable-core",
  };

  it("builds valid Task Scheduler v1.2 interactive logon XML and UTF-16LE buffer", () => {
    const xml = buildLogonTaskXml(sampleOptions);
    expect(xml).toContain(`xmlns="${TASK_SCHEDULER_XML_NAMESPACE}"`);
    expect(xml).toContain('<Task version="1.2"');
    expect(xml).toContain("<LogonTrigger>");
    expect(xml).toContain("<Enabled>true</Enabled>");
    expect(xml).toContain("<UserId>DESKTOP-TEST\\KartaUser</UserId>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(xml).toContain("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>");
    expect(xml).toContain("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>");
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(xml).toContain("<Interval>PT1M</Interval>");
    expect(xml).toContain("<Count>3</Count>");
    expect(xml).toContain("daemon");

    const validation = validateLogonTaskXml(xml);
    expect(validation.valid).toBe(true);
    expect(validation.session0Safe).toBe(true);
    expect(validation.logonTrigger).toBe(true);
    expect(validation.interactiveTokenOnly).toBe(true);
    expect(validation.errors).toEqual([]);

    // Verify UTF-16LE BOM encoding round-trips cleanly.
    const encoded = encodeTaskXmlUtf16Le(xml);
    expect(encoded[0]).toBe(0xff);
    expect(encoded[1]).toBe(0xfe);
    expect(encoded.subarray(2).toString("utf16le")).toBe(xml);
  });

  it("HARD SECURITY INVARIANT: strictly rejects S4U, Password, ServiceAccount, InteractiveTokenOrPassword, and BootTrigger", () => {
    const validXml = buildLogonTaskXml(sampleOptions);
    expect(FORBIDDEN_SESSION0_TOKENS).toEqual([
      "S4U",
      "Password",
      "ServiceAccount",
      "InteractiveTokenOrPassword",
      "BootTrigger",
    ]);

    const tamperedCases: Array<{ name: string; xml: string }> = [
      {
        name: "LogonType S4U",
        xml: validXml.replace("InteractiveToken", "S4U"),
      },
      {
        name: "LogonType Password",
        xml: validXml.replace("InteractiveToken", "Password"),
      },
      {
        name: "LogonType ServiceAccount",
        xml: validXml.replace("InteractiveToken", "ServiceAccount"),
      },
      {
        name: "LogonType InteractiveTokenOrPassword",
        xml: validXml.replace("InteractiveToken", "InteractiveTokenOrPassword"),
      },
      {
        name: "BootTrigger replacing LogonTrigger",
        xml: validXml
          .replace("<LogonTrigger>", "<BootTrigger>")
          .replace("</LogonTrigger>", "</BootTrigger>"),
      },
      {
        name: "BootTrigger appended alongside LogonTrigger",
        xml: validXml.replace(
          "</Triggers>",
          "<BootTrigger><Enabled>true</Enabled></BootTrigger></Triggers>",
        ),
      },
      {
        name: "Entity-obfuscated S4U",
        xml: validXml.replace("InteractiveToken", "&#83;4U"),
      },
      {
        name: "Dual LogonType smuggling",
        xml: validXml.replace(
          "<LogonType>InteractiveToken</LogonType>",
          "<LogonType>InteractiveToken</LogonType><LogonType>S4U</LogonType>",
        ),
      },
      {
        name: "NT AUTHORITY\\SYSTEM account",
        xml: validXml.replaceAll("DESKTOP-TEST\\KartaUser", "NT AUTHORITY\\SYSTEM"),
      },
      {
        name: "HighestAvailable run level",
        xml: validXml.replace("LeastPrivilege", "HighestAvailable"),
      },
    ];

    for (const tc of tamperedCases) {
      const res = validateLogonTaskXml(tc.xml);
      expect(res.valid, `Expected rejection for ${tc.name}`).toBe(false);
      expect(res.errors.length, `Expected error details for ${tc.name}`).toBeGreaterThan(0);
      expect(() => assertValidLogonTaskXml(tc.xml)).toThrow();
    }
  });

  it("registerLogonTask invokes schtasks with UTF-16LE XML and rejects tampered XML BEFORE running schtasks", async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; xmlExistsDuringCall: boolean; hadBom: boolean }> = [];
    const mockRunner: TaskSchedulerCommandRunner = async (cmd, args): Promise<CommandRunResult> => {
      const xmlFlagIdx = args.indexOf("/XML");
      const xmlPath = xmlFlagIdx >= 0 ? args[xmlFlagIdx + 1] : undefined;
      let xmlExistsDuringCall = false;
      let hadBom = false;
      if (xmlPath && fs.existsSync(xmlPath)) {
        xmlExistsDuringCall = true;
        const buf = fs.readFileSync(xmlPath);
        hadBom = buf[0] === 0xff && buf[1] === 0xfe;
      }
      calls.push({ cmd, args, xmlExistsDuringCall, hadBom });
      return { exitCode: 0, stdout: "SUCCESS: The scheduled task has successfully been created.", stderr: "" };
    };

    const res = await registerLogonTask({
      ...sampleOptions,
      runner: mockRunner,
    });

    expect(res.registered).toBe(true);
    expect(res.taskName).toBe("KartaCore_Test_Unit");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain("/Create");
    expect(calls[0]?.args).toContain("KartaCore_Test_Unit");
    expect(calls[0]?.xmlExistsDuringCall).toBe(true);
    expect(calls[0]?.hadBom).toBe(true);

    // Temp XML file must be deleted after registration.
    const xmlPathArg = calls[0]!.args[calls[0]!.args.indexOf("/XML") + 1]!;
    expect(fs.existsSync(xmlPathArg)).toBe(false);

    // Tampered XML must be rejected BEFORE calling schtasks.
    const tampered = res.xml.replace("InteractiveToken", "S4U");
    await expect(
      registerLogonTask({
        taskName: "KartaCore_Test_Unit",
        xml: tampered,
        runner: mockRunner,
      }),
    ).rejects.toThrow(/S4U|Session 0/i);
    expect(calls).toHaveLength(1);
  });

  it("unregisterLogonTask and queryLogonTaskStatus handle registered, missing, and tampered states", async () => {
    const validXml = buildLogonTaskXml({ ...sampleOptions, taskName: DEFAULT_TASK_NAME });

    const registeredRunner: TaskSchedulerCommandRunner = async (_cmd, args) => {
      if (args.includes("/XML")) {
        return { exitCode: 0, stdout: validXml, stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: [
          "TaskName:      \\KartaCore",
          "Next Run Time: N/A",
          "Status:        Ready",
          "Last Run Time: 12/13/2026 06:00:00",
          "Last Result:   0",
        ].join("\r\n"),
        stderr: "",
      };
    };

    const status = await queryLogonTaskStatus({ runner: registeredRunner });
    expect(status.registered).toBe(true);
    expect(status.state).toBe("Ready");
    expect(status.logonTrigger).toBe(true);
    expect(status.interactiveTokenOnly).toBe(true);
    expect(status.session0Safe).toBe(true);
    expect(status.lastTaskResult).toBe(0);
    expect(() => TaskSchedulerStatusSchema.parse(toSharedTaskSchedulerStatus(status))).not.toThrow();

    // Missing task returns clean NotRegistered.
    const missingRunner: TaskSchedulerCommandRunner = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "ERROR: The system cannot find the file specified.",
    });

    const missingStatus = await queryLogonTaskStatus({
      taskName: "KartaCore_Test_Missing",
      runner: missingRunner,
    });
    expect(missingStatus.registered).toBe(false);
    expect(missingStatus.state).toBe("NotRegistered");

    const delMissing = await unregisterLogonTask({
      taskName: "KartaCore_Test_Missing",
      runner: missingRunner,
    });
    expect(delMissing.existed).toBe(false);
    expect(delMissing.removed).toBe(false);

    // Invalid task names are rejected.
    expect(() => validateTaskName("../escape")).toThrow();
    expect(() => validateTaskName("bad;cmd")).toThrow();
  });
});

describe("Installer Hooks, Tauri Bundle Config & Code Signing (§8 & §10)", () => {
  it("installer/tauri-bundle-config.json specifies portable-Node resources and forbids Node SEA", () => {
    const cfgPath = path.join(REPO_ROOT, "installer", "tauri-bundle-config.json");
    expect(fs.existsSync(cfgPath)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as {
      identifier: string;
      bundle: {
        targets: string[];
        resources: Record<string, string>;
      };
      portableCoreLayout: {
        portableNode: boolean;
        nodeSea: boolean;
        runtimeExecutable: string;
        entrypoint: string;
      };
    };

    expect(parsed.identifier).toBe("com.anviktalabs.karta");
    expect(parsed.bundle.targets).toContain("msi");
    expect(parsed.bundle.targets).toContain("nsis");
    expect(parsed.portableCoreLayout.portableNode).toBe(true);
    expect(parsed.portableCoreLayout.nodeSea).toBe(false);
    expect(parsed.portableCoreLayout.runtimeExecutable).toBe("portable-core/node.exe");
    expect(parsed.portableCoreLayout.entrypoint).toBe("portable-core/core.mjs");
    expect(parsed.bundle.resources["../../dist/portable-core/node.exe"]).toBe(
      "portable-core/node.exe",
    );
    expect(parsed.bundle.resources["../../dist/portable-core/core.mjs"]).toBe(
      "portable-core/core.mjs",
    );
    expect(parsed.bundle.resources["../../installer/post-install.ps1"]).toBe(
      "installer/post-install.ps1",
    );
    expect(parsed.bundle.resources["../../installer/pre-uninstall.ps1"]).toBe(
      "installer/pre-uninstall.ps1",
    );
  });

  it("post-install.ps1 writes local-only config in isolated dir without overwriting existing config, and pre-uninstall.ps1 preserves user data by default", () => {
    if (process.platform !== "win32") return;

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "karta-installer-hook-test-"));
    const tempConfigDir = path.join(tempRoot, "Karta");
    const postInstallScript = path.join(REPO_ROOT, "installer", "post-install.ps1");
    const preUninstallScript = path.join(REPO_ROOT, "installer", "pre-uninstall.ps1");

    try {
      // Fresh post-install writes local-only Lite config without touching real %APPDATA% or Task Scheduler.
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          postInstallScript,
          "-ConfigDir",
          tempConfigDir,
          "-TierOverride",
          "lite",
          "-SkipTaskScheduler",
          "-SkipOcrCheck",
        ],
        { encoding: "utf8", windowsHide: true, timeout: 20_000 },
      );

      const cfgPath = path.join(tempConfigDir, "config.yaml");
      expect(fs.existsSync(cfgPath)).toBe(true);
      const writtenYaml = fs.readFileSync(cfgPath, "utf8");
      const parsed = parseConfigYaml(writtenYaml);
      expect(parsed.hardware.tier).toBe("lite");
      expect(parsed.local.ctx_size).toBe(8192);
      expect(parsed.brain.fast).toBe("local:lfm3-1.7b");
      expect(parsed.brain.vision).toBe("ask-user");
      expect(parsed.brain.asr_fallback).toBeUndefined();

      // Re-running post-install WITHOUT -ForceConfig preserves existing user edits.
      const customMarker = "# user-custom-preserved\n";
      fs.writeFileSync(cfgPath, customMarker + writtenYaml, "utf8");
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          postInstallScript,
          "-ConfigDir",
          tempConfigDir,
          "-TierOverride",
          "standard",
          "-SkipTaskScheduler",
          "-SkipOcrCheck",
        ],
        { encoding: "utf8", windowsHide: true, timeout: 20_000 },
      );
      expect(fs.readFileSync(cfgPath, "utf8").startsWith(customMarker)).toBe(true);

      // pre-uninstall WITHOUT -PurgeUserData preserves user config.yaml.
      // Scope -InstallDir to tempRoot so concurrent test suites' karta-native-host.exe / node.exe processes are never touched.
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          preUninstallScript,
          "-InstallDir",
          tempRoot,
          "-ConfigDir",
          tempConfigDir,
          "-GracefulTimeoutMs",
          "200",
          "-TaskName",
          "KartaCore_NonExistent_UnitTest_9999",
          "-StopEventName",
          "Local\\karta-stop-nonexistent-unit-test",
        ],
        { encoding: "utf8", windowsHide: true, timeout: 20_000 },
      );
      expect(fs.existsSync(cfgPath)).toBe(true);

      // pre-uninstall WITH -PurgeUserData removes the temp Karta config dir cleanly.
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          preUninstallScript,
          "-InstallDir",
          tempRoot,
          "-ConfigDir",
          tempConfigDir,
          "-GracefulTimeoutMs",
          "200",
          "-TaskName",
          "KartaCore_NonExistent_UnitTest_9999",
          "-StopEventName",
          "Local\\karta-stop-nonexistent-unit-test",
          "-PurgeUserData",
        ],
        { encoding: "utf8", windowsHide: true, timeout: 20_000 },
      );
      expect(fs.existsSync(tempConfigDir)).toBe(false);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("sign-artifacts.ps1 -DryRun validates inventory covering all 5 artifact targets without modifying files", () => {
    if (process.platform !== "win32") return;

    const signScript = path.join(REPO_ROOT, "scripts", "packaging", "sign-artifacts.ps1");
    const output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", signScript, "-DryRun"],
      { encoding: "utf8", windowsHide: true, timeout: 20_000 },
    );

    expect(output).toContain("karta-app.exe");
    expect(output).toContain("node.exe");
    expect(output).toContain("karta-native-host.exe");
    expect(output).toContain("karta-native.node");
    expect(output).toMatch(/msi|nsis/i);
    expect(output).toContain("DryRun validation complete");
  });

  it("live Windows hardware probe completes cleanly within timeout and produces a valid HardwareTierReport", async () => {
    const report = await detectHardwareTier({ gpuProbeTimeoutMs: 4_000 });
    expect(["lite", "standard", "gpu"]).toContain(report.effectiveTier);
    expect(report.totalRamGb).toBeGreaterThan(0);
    expect(report.cpuCores).toBeGreaterThanOrEqual(1);
    expect(report.recommendedCtxSize).toBe(report.effectiveTier === "lite" ? 8192 : 16384);
    expect(() => HardwareTierReportSchema.parse(toSharedHardwareTierReport(report))).not.toThrow();
  });

  it("staged portable-core bundle-manifest.json (if present) enforces portableNode=true, nodeSea=false, and valid SHA-256 checksums", () => {
    const stagedDir = path.join(REPO_ROOT, "dist", "portable-core");
    const manifestPath = path.join(stagedDir, "bundle-manifest.json");
    if (!fs.existsSync(manifestPath)) return;

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      portableNode: boolean;
      nodeSea: boolean;
      entrypoint: string;
      runtimeExecutable: string;
      files: Array<{ path: string; size: number; sha256: string }>;
    };

    expect(manifest.portableNode).toBe(true);
    expect(manifest.nodeSea).toBe(false);
    expect(manifest.entrypoint).toBe("core.mjs");
    expect(manifest.runtimeExecutable).toBe("node.exe");
    expect(manifest.files.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(stagedDir, "sea-config.json"))).toBe(false);

    const filePaths = new Set(manifest.files.map((f) => f.path));
    expect(filePaths.has("node.exe")).toBe(true);
    expect(filePaths.has("core.mjs")).toBe(true);
    expect(filePaths.has("config.default.yaml")).toBe(true);
    for (const f of manifest.files) {
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
