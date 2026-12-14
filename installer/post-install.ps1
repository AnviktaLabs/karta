<#
.SYNOPSIS
    Karta post-install hook (Architecture v6.1 §1.1, §2.2, §2.5, §3, §10).

.DESCRIPTION
    PowerShell 5.1 compatible installer hook executed after Karta files are laid down:
      1. Detects hardware tier (Lite 8 GB / Standard 12-16 GB+ / GPU Boost).
      2. Writes an initial strictly LOCAL-ONLY config.yaml if absent (NEVER overwrites
         an existing user config unless -ForceConfig is explicitly passed).
      3. Registers the Windows Task Scheduler logon task (default: KartaCore) using
         LogonTrigger + InteractiveToken + LeastPrivilege (NEVER Session 0).
      4. Checks Windows Hindi OCR language pack availability (Language.Basic~~~hi-IN)
         and prints an informational notice without failing installation.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = "",
    [string]$ConfigDir = "",
    [string]$TaskName = "KartaCore",
    [ValidateSet("auto", "lite", "standard", "gpu")]
    [string]$TierOverride = "auto",
    [string]$UserId = "",
    [switch]$ForceConfig,
    [switch]$SkipTaskScheduler,
    [switch]$SkipOcrCheck,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Resolve portable-core runtime directory.
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    $bundledPortable = Join-Path (Split-Path -Parent $PSScriptRoot) "portable-core"
    $devPortable = Join-Path (Split-Path -Parent $PSScriptRoot) "dist\portable-core"
    if (Test-Path -LiteralPath (Join-Path $bundledPortable "core.mjs") -PathType Leaf) {
        $InstallDir = (Resolve-Path -LiteralPath $bundledPortable).Path
    } elseif (Test-Path -LiteralPath (Join-Path $devPortable "core.mjs") -PathType Leaf) {
        $InstallDir = (Resolve-Path -LiteralPath $devPortable).Path
    } else {
        $InstallDir = $devPortable
    }
} else {
    $InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
}

if ([string]::IsNullOrWhiteSpace($ConfigDir)) {
    if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
        $ConfigDir = Join-Path $env:APPDATA "Karta"
    } else {
        $ConfigDir = Join-Path $HOME "AppData\Roaming\Karta"
    }
} else {
    $ConfigDir = [System.IO.Path]::GetFullPath($ConfigDir)
}

if ([string]::IsNullOrWhiteSpace($UserId)) {
    if (-not [string]::IsNullOrWhiteSpace($env:USERDOMAIN) -and -not [string]::IsNullOrWhiteSpace($env:USERNAME)) {
        $UserId = "$($env:USERDOMAIN)\$($env:USERNAME)"
    } elseif (-not [string]::IsNullOrWhiteSpace($env:USERNAME)) {
        $UserId = $env:USERNAME
    } else {
        $UserId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    }
}

function Escape-XmlText {
    param([string]$Value)
    return [System.Security.SecurityElement]::Escape($Value)
}

function Get-CoreCliHardwareTier {
    param(
        [string]$RuntimeDir,
        [string]$Override
    )

    $nodeExe = Join-Path $RuntimeDir "node.exe"
    $coreMjs = Join-Path $RuntimeDir "core.mjs"
    if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf) -or -not (Test-Path -LiteralPath $coreMjs -PathType Leaf)) {
        return $null
    }

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $cliArgs = @($coreMjs, "tier", "--json")
        if ($Override -ne "auto") {
            $cliArgs += @("--override", $Override)
        }
        $jsonOut = & $nodeExe @cliArgs 2>$null
        if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace(($jsonOut -join ""))) {
            return $null
        }
        $parsed = ($jsonOut -join "`n") | ConvertFrom-Json
        if (-not $parsed -or -not $parsed.PSObject.Properties['effectiveTier'] -or -not $parsed.effectiveTier) {
            return $null
        }
        $gpuNameVal = ""
        if ($parsed.PSObject.Properties['gpu'] -and $parsed.gpu -and $parsed.gpu.detected -and $parsed.gpu.PSObject.Properties['name']) {
            $gpuNameVal = [string]$parsed.gpu.name
        }
        return [PSCustomObject]@{
            DetectedTier  = [string]$parsed.detectedTier
            EffectiveTier = [string]$parsed.effectiveTier
            TotalRamGb    = [double]$parsed.totalRamGb
            FreeRamGb     = [double]$parsed.freeRamGb
            CtxSize       = [int]$parsed.recommendedCtxSize
            GpuName       = $gpuNameVal
            Source        = "core-cli"
        }
    } catch {
        return $null
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Get-DiscreteGpuName {
    $regMem = @{}
    $regPaths = Get-ChildItem 'HKLM:\SYSTEM\ControlSet001\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue |
        Where-Object { $_.PSChildName -match '^[0-9]{4}$' }
    foreach ($rp in $regPaths) {
        $props = Get-ItemProperty -Path $rp.PSPath -ErrorAction SilentlyContinue
        if (-not $props) { continue }
        $descProp = $props.PSObject.Properties['DriverDesc']
        $qwProp = $props.PSObject.Properties['HardwareInformation.qwMemorySize']
        if (-not $descProp -or -not $descProp.Value -or -not $qwProp -or -not $qwProp.Value) { continue }
        $descKey = [string]$descProp.Value
        $qw = [uint64]$qwProp.Value
        if (-not $regMem.ContainsKey($descKey) -or $qw -gt $regMem[$descKey]) {
            $regMem[$descKey] = $qw
        }
    }

    $vcs = Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue
    foreach ($vc in $vcs) {
        $name = [string]$vc.Name
        if ([string]::IsNullOrWhiteSpace($name)) { continue }
        $adapterBytes = if ($vc.AdapterRAM) { [uint64]$vc.AdapterRAM } else { [uint64]0 }
        $qwBytes = if ($regMem.ContainsKey($name)) { [uint64]$regMem[$name] } else { [uint64]0 }
        $vramGb = [double]([Math]::Max($adapterBytes, $qwBytes)) / 1GB
        $isDiscrete = ($name -match 'NVIDIA|GeForce|RTX|GTX|Radeon RX|Intel.*Arc') -and ($name -notmatch 'Microsoft Basic|VMware|VirtualBox')
        if ($isDiscrete -and $vramGb -ge 3.9) {
            return $name
        }
    }
    return ""
}

function Get-DetectedHardwareTier {
    param(
        [string]$RuntimeDir,
        [string]$Override
    )

    $cliTier = Get-CoreCliHardwareTier -RuntimeDir $RuntimeDir -Override $Override
    if ($cliTier) {
        return $cliTier
    }

    # PowerShell CIM fallback matching Architecture v6.1 §2.5 thresholds.
    $cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction SilentlyContinue
    $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction SilentlyContinue
    $totalRamGb = if ($cs -and $cs.TotalPhysicalMemory) { [math]::Round(($cs.TotalPhysicalMemory / 1GB), 1) } else { 8.0 }
    $freeRamGb = if ($os -and $os.FreePhysicalMemory) { [math]::Round((($os.FreePhysicalMemory * 1KB) / 1GB), 1) } else { 4.0 }
    $discreteGpuName = Get-DiscreteGpuName

    $detected = "standard"
    if (-not [string]::IsNullOrWhiteSpace($discreteGpuName)) {
        $detected = "gpu"
    } elseif ($totalRamGb -le 10.5 -or $freeRamGb -lt 4.5) {
        $detected = "lite"
    }

    $effective = if ($Override -ne "auto") { $Override } else { $detected }
    $ctx = if ($effective -eq "lite") { 8192 } else { 16384 }

    return [PSCustomObject]@{
        DetectedTier  = $detected
        EffectiveTier = $effective
        TotalRamGb    = $totalRamGb
        FreeRamGb     = $freeRamGb
        CtxSize       = $ctx
        GpuName       = $discreteGpuName
        Source        = "powershell-cim"
    }
}

function Build-LocalOnlyConfigYaml {
    param([PSCustomObject]$TierInfo)

    if ($TierInfo.EffectiveTier -eq "lite") {
        return @"
# %APPDATA%\Karta\config.yaml
# Generated by Karta installer (lite tier: $($TierInfo.TotalRamGb) GB RAM, $($TierInfo.FreeRamGb) GB free).
# Shipped default is strictly LOCAL-ONLY.
# Cloud roles are commented out: with no API key configured, Karta makes zero
# network requests to any cloud LLM provider.

brain:
  fast:    local:lfm3-1.7b          # intent parsing, routine actions (resident)
  planner: local:lfm3-1.7b          # local planning (Lite tier)
  vision:  ask-user                 # Lite tier: point-at-element / numbered-mark screenshots
  # planner: google:gemini-3.8-flash  # optional upgrade; requires GOOGLE_GENERATIVE_AI_API_KEY
  # vision:  google:gemini-3.8-flash  # optional upgrade; requires GOOGLE_GENERATIVE_AI_API_KEY
  # asr_fallback: google:gemini-3.8-flash  # opt-in cloud audio fallback

local:
  baseURL: auto                     # Karta picks a free 127.0.0.1 port for llama-server
  model:   LFM3-1.7B-Q4_K_M.gguf
  ctx_size: 8192                    # Explicit Lite-tier context cap (§2.5 Rule #1)
  models:
    lfm3-1.7b:
      file: LFM3-1.7B-Q4_K_M.gguf
      keep_resident: true
      idle_unload_seconds: 120
      ctx_size: 8192

custom_providers: {}                # optional: any OpenAI-compatible endpoint

cost_guard:
  enabled: false
  daily_token_cap: 500000
  daily_inr_cap: 200

hardware:
  tier: lite                        # auto | lite | standard | gpu
"@
    }

    return @"
# %APPDATA%\Karta\config.yaml
# Generated by Karta installer ($($TierInfo.EffectiveTier) tier: $($TierInfo.TotalRamGb) GB RAM, $($TierInfo.FreeRamGb) GB free).
# Shipped default is strictly LOCAL-ONLY.
# Cloud roles are commented out: with no API key configured, Karta makes zero
# network requests to any cloud LLM provider.

brain:
  fast:    local:lfm3-1.7b-q8       # intent parsing, routine actions (resident)
  planner: local:gemma-4-e2b        # local planner (loaded on demand, 120s idle unload)
  vision:  local:gemma-4-e2b        # screenshot grounding (loaded on demand, 120s idle unload)
  # planner: google:gemini-3.8-flash  # optional upgrade; requires GOOGLE_GENERATIVE_AI_API_KEY
  # vision:  google:gemini-3.8-flash  # optional upgrade; requires GOOGLE_GENERATIVE_AI_API_KEY
  # asr_fallback: google:gemini-3.8-flash  # opt-in cloud audio fallback

local:
  baseURL: auto                     # Karta picks a free 127.0.0.1 port for llama-server
  model:   LFM3-1.7B-Q8_0.gguf
  ctx_size: 16384                   # Explicit Standard/GPU tier context cap (§2.5)
  models:
    lfm3-1.7b-q8:
      file: LFM3-1.7B-Q8_0.gguf
      keep_resident: true
      idle_unload_seconds: 120
      ctx_size: 16384
    lfm3-1.7b:
      file: LFM3-1.7B-Q4_K_M.gguf
      keep_resident: false
      idle_unload_seconds: 120
      ctx_size: 16384
    gemma-4-e2b:
      file: gemma-4-E2B-it-Q4_0.gguf
      mmproj: mmproj-gemma-4-E2B-it-Q8_0.gguf
      keep_resident: false
      idle_unload_seconds: 120
      ctx_size: 16384

custom_providers: {}                # optional: any OpenAI-compatible endpoint

cost_guard:
  enabled: false
  daily_token_cap: 500000
  daily_inr_cap: 200

hardware:
  tier: $($TierInfo.EffectiveTier)                        # auto | lite | standard | gpu
"@
}

function Build-InteractiveLogonTaskXml {
    param(
        [string]$Name,
        [string]$Account,
        [string]$NodeExePath,
        [string]$CoreMjsPath,
        [string]$WorkDir
    )

    $escName = Escape-XmlText $Name
    $escAccount = Escape-XmlText $Account
    $escNode = Escape-XmlText $NodeExePath
    $escArgs = Escape-XmlText ('"' + $CoreMjsPath + '" daemon')
    $escWork = Escape-XmlText $WorkDir

    $xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>$escAccount</Author>
    <Description>Karta headless Core daemon (interactive user session; runs only when user is logged on)</Description>
    <URI>\$escName</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>$escAccount</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$escAccount</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$escNode</Command>
      <Arguments>$escArgs</Arguments>
      <WorkingDirectory>$escWork</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@

    # Hard anti-Session-0 security invariant check (§1.1 & §10).
    foreach ($forbidden in @("S4U", "ServiceAccount", "InteractiveTokenOrPassword", "BootTrigger", "<LogonType>Password</LogonType>", "HighestAvailable", "NT AUTHORITY\SYSTEM", "LocalSystem", "LocalService", "NetworkService")) {
        if ($xml.IndexOf($forbidden, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            throw "Security invariant violation: forbidden Session-0 or elevated token '$forbidden' found in Task Scheduler XML."
        }
    }
    if ($xml -notmatch '<LogonType>InteractiveToken</LogonType>' -or $xml -notmatch '<RunLevel>LeastPrivilege</RunLevel>' -or $xml -notmatch '<LogonTrigger>') {
        throw "Security invariant violation: Task Scheduler XML must specify LogonTrigger + InteractiveToken + LeastPrivilege."
    }

    return $xml
}

function Test-HindiOcrLanguagePack {
    $hindiInstalled = $false
    try {
        # Check installed Windows.Media.Ocr languages via WinRT if available, or CBS packages (non-admin friendly).
        $cbsKey = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\Packages"
        if (Test-Path -LiteralPath $cbsKey) {
            $ocrPkg = Get-ChildItem -LiteralPath $cbsKey -ErrorAction SilentlyContinue |
                Where-Object { $_.PSChildName -match 'LanguageFeatures-OCR-hi-in|LanguageFeatures-Basic-hi-in' } |
                Select-Object -First 1
            if ($ocrPkg) {
                $hindiInstalled = $true
            }
        }
    } catch {
        # Non-blocking check.
    }

    if ($hindiInstalled) {
        Write-Host "  Hindi OCR (hi-IN): Installed."
    } else {
        Write-Host "  Hindi OCR (hi-IN): Not detected — Windows local OCR will run English-only until installed."
        Write-Host "  Optional install (Admin PowerShell): Add-WindowsCapability -Online -Name Language.Basic~~~hi-IN~0.0.1.0"
    }
}

Write-Host "Karta Post-Install Setup (§1.1, §2.5, §3, §10)"
Write-Host "  Install Dir:  $InstallDir"
Write-Host "  Config Dir:   $ConfigDir"
Write-Host "  Task Name:    $TaskName"
Write-Host "  User Account: $UserId"
if ($DryRun) {
    Write-Host "  Mode:         DRY RUN (no files or scheduled tasks will be modified)"
}

$tierInfo = Get-DetectedHardwareTier -RuntimeDir $InstallDir -Override $TierOverride
Write-Host ""
Write-Host "1. Hardware Tier Detection ($($tierInfo.Source)):"
Write-Host "   Detected: $($tierInfo.DetectedTier) | Effective: $($tierInfo.EffectiveTier) | RAM: $($tierInfo.TotalRamGb) GB total ($($tierInfo.FreeRamGb) GB free) | ctx_size: $($tierInfo.CtxSize)"
if (-not [string]::IsNullOrWhiteSpace($tierInfo.GpuName)) {
    Write-Host "   Discrete GPU: $($tierInfo.GpuName)"
}

# Preserve existing user config unless -ForceConfig is explicitly passed.
$configPath = Join-Path $ConfigDir "config.yaml"
Write-Host ""
Write-Host "2. Local-Only Configuration:"
if ((Test-Path -LiteralPath $configPath -PathType Leaf) -and (-not $ForceConfig)) {
    Write-Host "   Preserving existing user config at $configPath (pass -ForceConfig to overwrite)."
} else {
    $yamlContent = Build-LocalOnlyConfigYaml -TierInfo $tierInfo
    if ($DryRun) {
        Write-Host "   [DryRun] Would write local-only config ($($tierInfo.EffectiveTier) tier, ctx_size=$($tierInfo.CtxSize)) to $configPath"
    } else {
        New-Item -ItemType Directory -Path $ConfigDir -Force | Out-Null
        [System.IO.File]::WriteAllText($configPath, $yamlContent, [System.Text.UTF8Encoding]::new($false))
        Write-Host "   Wrote local-only config ($($tierInfo.EffectiveTier) tier) to $configPath"
    }
}

Write-Host ""
Write-Host "3. Windows Task Scheduler (Interactive User Session — Never Session 0):"
if ($SkipTaskScheduler) {
    Write-Host "   Skipped (-SkipTaskScheduler)."
} else {
    $nodeExePath = Join-Path $InstallDir "node.exe"
    $coreMjsPath = Join-Path $InstallDir "core.mjs"
    $taskXml = Build-InteractiveLogonTaskXml `
        -Name $TaskName `
        -Account $UserId `
        -NodeExePath $nodeExePath `
        -CoreMjsPath $coreMjsPath `
        -WorkDir $InstallDir

    if ($DryRun) {
        Write-Host "   [DryRun] Validated Task Scheduler v1.2 XML for '\$TaskName' (LogonTrigger + InteractiveToken + LeastPrivilege)."
    } else {
        $tmpXml = Join-Path ([System.IO.Path]::GetTempPath()) ("karta-task-" + [Guid]::NewGuid().ToString("N") + ".xml")
        try {
            $utf16LeWithBom = [System.Text.UnicodeEncoding]::new($false, $true)
            [System.IO.File]::WriteAllText($tmpXml, $taskXml, $utf16LeWithBom)
            & schtasks.exe /Create /TN $TaskName /XML $tmpXml /F | Out-Null
            if ($LASTEXITCODE -ne 0) {
                throw "schtasks.exe /Create failed with exit code $LASTEXITCODE for task '$TaskName'."
            }
            Write-Host "   Registered interactive logon task '\$TaskName' (LogonTrigger + InteractiveToken)."
        } finally {
            if (Test-Path -LiteralPath $tmpXml -PathType Leaf) {
                Remove-Item -LiteralPath $tmpXml -Force -ErrorAction SilentlyContinue
            }
        }
    }
}

Write-Host ""
Write-Host "4. Windows Local OCR Check (§3):"
if ($SkipOcrCheck) {
    Write-Host "   Skipped (-SkipOcrCheck)."
} else {
    Test-HindiOcrLanguagePack
}

Write-Host ""
Write-Host "Note: Karta never bundles AI model weights. Download local GGUF weights in the Karta app (with inline licence display) or point Karta at any local .gguf file already on disk."
Write-Host "Post-install setup complete."
exit 0
