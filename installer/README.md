# Karta Windows Packaging, Installer & Code Signing Guide

This guide documents Karta's Windows packaging architecture per **Architecture v6.1 §1.1, §2.5, §8, and §10**.

## 1. Portable-Node Runtime Layout (No Node SEA)

Per **§8**, Karta **never uses Node.js Single Executable Applications (Node SEA)**. Node SEA cannot load native `.node` addons or DLLs directly from inside the binary without extracting them to `%TEMP%`, which triggers Windows Defender / antivirus false positives.

Instead, Karta stages a clean **portable Node.js runtime folder** at `dist/portable-core/`:

```text
dist/portable-core/
├── node.exe                        # Portable Node.js LTS runtime (never SEA)
├── core.mjs                        # esbuild ESM bundle of packages/core + workspace TS deps
├── package.json                    # Minimal ESM marker ("type": "module")
├── config.default.yaml             # Strictly local-only default config (§2.2)
├── bundle-manifest.json            # Version, Node version, tier defaults, SHA-256 checksums
├── native/
│   ├── karta-native.node           # Side-by-side napi-rs addon (vault, sandbox, redaction)
│   └── karta-native-host.exe       # Side-by-side Rust host (UIA, capture, OCR, voice)
├── node_modules/
│   └── playwright-core/            # Externalized side-by-side; drives system Edge (no Chromium)
└── recipes/
    └── browser/*.json              # Built-in task recipes
```

> **Model weights are never bundled.** Karta ships zero GGUF/ONNX weights inside the installer. Users download curated weights through the Karta UI/CLI (which displays an inline licence badge + link + one-time acceptance checkbox for custom-licensed weights) or select any `.gguf` file already on disk with zero gate.

### Staging and Standalone Zero-Key Verification

```powershell
# Stage dist/portable-core/ and verify all SHA-256 checksums + isolated zero-key boot:
node scripts/packaging/build-portable-core.mjs --verify

# Optional flags:
#   --out <dir>        Custom output directory
#   --node-exe <path>  Explicit portable node.exe path
#   --strict-native    Fail if karta-native.node or karta-native-host.exe is not built
#   --verify-only      Verify an existing staged directory without rebuilding
#   --json             Emit structured JSON output
```

`--verify` runs staged `node.exe core.mjs` inside a disposable `%TEMP%` directory with isolated `APPDATA` and **all cloud API key environment variables stripped**, checking `--version`, `models list`, `init --yes`, `brain status`, external `playwright-core` resolution, `native/karta-native.node` loading, and every SHA-256 checksum in `bundle-manifest.json`.

---

## 2. Hardware Tier Detection (§2.5)

Implemented in `packages/core/src/tier-detect.ts` and executed during `installer/post-install.ps1`:

| Tier | Detection Rule | `ctx_size` | Default Local Roles | Memory Rules |
|---|---|---|---|---|
| **Lite** | `≤ 10.5 GB` total RAM, OR `< 4.5 GB` free RAM with no discrete GPU | `8192` | `fast = local:lfm3-1.7b`, `planner = local:lfm3-1.7b`, `vision = ask-user` | Only `fast` stays resident; ASR/TTS unload after `120s` idle; WebView2 destroyed on minimize to tray |
| **Standard** | `≥ 12 GB` total RAM and `≥ 4.5 GB` free RAM | `16384` | `fast = local:lfm3-1.7b-q8`, `planner = local:gemma-4-e2b`, `vision = local:gemma-4-e2b` | `fast` resident; Gemma 4 E2B + ASR/TTS loaded on demand (`120s` idle unload) |
| **GPU Boost** | Discrete CUDA (NVIDIA) or Vulkan (AMD/Intel Arc) GPU with `≥ 4 GB` VRAM | `16384` | Same as Standard + CUDA/Vulkan offload hint | Layers offloaded via `llama-server` Vulkan/CUDA |

Explicit user overrides (`lite`, `standard`, `gpu`) are always honored. Generated configs are **strictly local-only** (cloud provider lines remain commented out).

---

## 3. Interactive User-Session Startup via Task Scheduler (§1.1)

Implemented in `packages/core/src/task-scheduler.ts` and invoked by `installer/post-install.ps1`:

- Task name: `KartaCore` (configurable for isolated test runs).
- Trigger: `<LogonTrigger><Enabled>true</Enabled><UserId>DOMAIN\User</UserId></LogonTrigger>`.
- Principal: `<LogonType>InteractiveToken</LogonType>` + `<RunLevel>LeastPrivilege</RunLevel>` (**"Run only when user is logged on"**).
- Settings: `MultipleInstancesPolicy = IgnoreNew`, `DisallowStartIfOnBatteries = false`, `StopIfGoingOnBatteries = false`, `ExecutionTimeLimit = PT0S`, `RestartOnFailure` (`PT1M`, count `3`).
- Action: runs portable `node.exe` with `"<installDir>\core.mjs" daemon` and working directory `<installDir>`.

### Hard Security Invariant (No Session 0)

`validateLogonTaskXml()` strictly **rejects** any XML containing `S4U`, `Password`, `ServiceAccount`, `InteractiveTokenOrPassword`, `BootTrigger`, or system accounts (`NT AUTHORITY\SYSTEM`, `LocalService`, `NetworkService`). Session 0 breaks UI Automation, `SendInput`, `Windows.Graphics.Capture`, and WASAPI microphone capture.

---

## 4. Tauri 2 MSI / NSIS Resource Mapping

See [`installer/tauri-bundle-config.json`](./tauri-bundle-config.json) for the canonical Tauri 2 resource map to include inside `app/src-tauri/tauri.conf.json`.

### Key Resource Paths Inside Installed App Directory

- `portable-core/node.exe`
- `portable-core/core.mjs`
- `portable-core/package.json`
- `portable-core/config.default.yaml`
- `portable-core/bundle-manifest.json`
- `portable-core/native/karta-native.node`
- `portable-core/native/karta-native-host.exe`
- `portable-core/node_modules/playwright-core/**`
- `portable-core/recipes/**`
- `installer/post-install.ps1`
- `installer/pre-uninstall.ps1`

### Installer Lifecycle Hooks

- **Post-install (`installer/post-install.ps1`):**
  - Runs hardware tier detection (`core.mjs tier --json` with PowerShell CIM fallback).
  - Writes initial local-only `%APPDATA%\Karta\config.yaml` only if absent (never overwrites existing user config unless `-ForceConfig`).
  - Registers the `KartaCore` interactive logon Task Scheduler job.
  - Prints a non-blocking **Hindi OCR language pack (`Language.Basic~~~hi-IN`)** status notice (§3).
- **Pre-uninstall (`installer/pre-uninstall.ps1`):**
  - Signals `Local\karta-stop-default` for graceful shutdown, waits up to `2000 ms`, then stops any lingering Karta processes in the install directory.
  - Unregisters the `KartaCore` Task Scheduler task.
  - **Preserves `%APPDATA%\Karta`** by default unless `-PurgeUserData` is explicitly passed.

---

## 5. Authenticode Code Signing Pipeline (§8 & §10)

`scripts/packaging/sign-artifacts.ps1` signs all Windows binaries and installers using `signtool.exe` (`/fd SHA256 /td SHA256 /tr <rfc3161-url>`):

1. `karta-app.exe` (Tauri desktop app)
2. `node.exe` (portable Node runtime, plus optional launcher wrapper)
3. `karta-native-host.exe` (Rust native host)
4. `karta-native.node` (Rust napi-rs addon)
5. Tauri `.msi` and NSIS `.exe` installers

### Usage Modes

```powershell
# 1. Dry-run inventory + manifest + signtool validation (modifies zero files):
powershell -ExecutionPolicy Bypass -File scripts/packaging/sign-artifacts.ps1 -DryRun

# 2. Ephemeral self-signed verification test (signs a %TEMP% scratch copy,
#    verifies Get-AuthenticodeSignature, and cleans up temp cert + files):
powershell -ExecutionPolicy Bypass -File scripts/packaging/sign-artifacts.ps1 -SelfSignedTest

# 3. Production PFX via CI environment variables:
$env:KARTA_SIGN_PFX_PATH = "C:\secrets\karta-codesign.pfx"   # or KARTA_SIGN_PFX_BASE64
$env:KARTA_SIGN_PFX_PASSWORD = "<secret>"
$env:KARTA_SIGN_TIMESTAMP_URL = "http://timestamp.digicert.com"
powershell -ExecutionPolicy Bypass -File scripts/packaging/sign-artifacts.ps1 -StrictInventory

# 4. Windows Certificate Store:
powershell -ExecutionPolicy Bypass -File scripts/packaging/sign-artifacts.ps1 -CertThumbprint "<SHA1>"

# 5. Azure Trusted Signing hook:
powershell -ExecutionPolicy Bypass -File scripts/packaging/sign-artifacts.ps1 `
  -AzureTrustedSigning `
  -AzureDlibPath "C:\tools\Azure.CodeSigning.Dlib.dll" `
  -AzureMetadataPath "C:\secrets\trusted-signing-metadata.json"
```

> **Important:** Sign all portable-core binaries (`node.exe`, `karta-native-host.exe`, `karta-native.node`) **before** running the Tauri bundler, then re-sign the resulting `.msi` / `.exe` installers and `karta-app.exe` after bundling.
