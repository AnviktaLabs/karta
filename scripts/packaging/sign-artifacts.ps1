<#
.SYNOPSIS
    Signs Karta Windows binaries and installers using Authenticode SHA-256 (Architecture v6.1 §8 & §10).

.DESCRIPTION
    PowerShell 5.1 compatible code signing script covering:
      - karta-app.exe (Tauri desktop app)
      - node.exe (portable Node.js runtime — never Node SEA) and optional launcher wrapper
      - karta-native-host.exe (Rust UIA/capture/voice host)
      - karta-native.node (Rust napi-rs addon)
      - Tauri MSI / NSIS installers (*.msi, *.exe)

    Supported modes:
      1. Production PFX via environment variables:
         KARTA_SIGN_PFX_PATH or KARTA_SIGN_PFX_BASE64, KARTA_SIGN_PFX_PASSWORD, KARTA_SIGN_TIMESTAMP_URL
      2. Windows Certificate Store (-CertThumbprint)
      3. Azure Trusted Signing hook (-AzureTrustedSigning)
      4. -DryRun (validates inventory, bundle-manifest.json, and signtool discovery without modifying files)
      5. -SelfSignedTest (signs and verifies a scratch copy with an ephemeral cert in %TEMP%, then removes all temp artifacts and certs)

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts/packaging/sign-artifacts.ps1 -DryRun

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts/packaging/sign-artifacts.ps1 -SelfSignedTest
#>
[CmdletBinding()]
param(
    [string]$RepoRoot = "",
    [string]$PortableCoreDir = "",
    [string]$TauriReleaseDir = "",
    [string]$SignToolPath = "",
    [string]$CertThumbprint = "",
    [string]$CertStoreName = "My",
    [switch]$CertMachineStore,
    [switch]$AzureTrustedSigning,
    [string]$AzureDlibPath = "",
    [string]$AzureMetadataPath = "",
    [string]$TimestampUrl = "",
    [string[]]$ExtraFiles = @(),
    [switch]$DryRun,
    [switch]$SelfSignedTest,
    [switch]$StrictInventory
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
} else {
    $RepoRoot = (Resolve-Path $RepoRoot).Path
}

if ([string]::IsNullOrWhiteSpace($PortableCoreDir)) {
    $PortableCoreDir = Join-Path $RepoRoot "dist\portable-core"
}

if ([string]::IsNullOrWhiteSpace($TauriReleaseDir)) {
    $TauriReleaseDir = Join-Path $RepoRoot "app\src-tauri\target\release"
}

if ([string]::IsNullOrWhiteSpace($TimestampUrl)) {
    if (-not [string]::IsNullOrWhiteSpace($env:KARTA_SIGN_TIMESTAMP_URL)) {
        $TimestampUrl = $env:KARTA_SIGN_TIMESTAMP_URL
    } else {
        $TimestampUrl = "http://timestamp.digicert.com"
    }
}

function Find-SignTool {
    param([string]$ExplicitPath)

    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        if (Test-Path -LiteralPath $ExplicitPath -PathType Leaf) {
            return (Resolve-Path -LiteralPath $ExplicitPath).Path
        }
        throw "Specified -SignToolPath does not exist: $ExplicitPath"
    }

    $cmd = Get-Command "signtool.exe" -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
        return $cmd.Source
    }

    $kitsRoot = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
    if (Test-Path -LiteralPath $kitsRoot -PathType Container) {
        $versionDirs = Get-ChildItem -LiteralPath $kitsRoot -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
            Sort-Object { [version]$_.Name } -Descending

        foreach ($vDir in $versionDirs) {
            foreach ($arch in @("x64", "x86", "arm64")) {
                $candidate = Join-Path $vDir.FullName "$arch\signtool.exe"
                if (Test-Path -LiteralPath $candidate -PathType Leaf) {
                    return $candidate
                }
            }
        }
    }

    $ackCandidate = "${env:ProgramFiles(x86)}\Windows Kits\10\App Certification Kit\signtool.exe"
    if (Test-Path -LiteralPath $ackCandidate -PathType Leaf) {
        return $ackCandidate
    }

    return $null
}

function Resolve-FirstExistingPath {
    param([string[]]$Candidates)

    foreach ($c in $Candidates) {
        if (Test-Path -LiteralPath $c -PathType Leaf) {
            return $c
        }
    }
    return $null
}

function Get-SigningInventory {
    param(
        [string]$Root,
        [string]$PortableDir,
        [string]$TauriDir,
        [string[]]$AdditionalFiles
    )

    $items = New-Object System.Collections.ArrayList

    $tauriAppFound = Resolve-FirstExistingPath @(
        (Join-Path $TauriDir "karta-app.exe"),
        (Join-Path $TauriDir "karta.exe")
    )
    [void]$items.Add([PSCustomObject]@{
        Category = "tauri-app"
        Label    = "karta-app.exe"
        Path     = if ($tauriAppFound) { $tauriAppFound } else { Join-Path $TauriDir "karta-app.exe" }
        Exists   = [bool]$tauriAppFound
        Required = $true
    })

    # Portable Node.js runtime (never Node SEA — §8)
    $nodeExePath = Join-Path $PortableDir "node.exe"
    [void]$items.Add([PSCustomObject]@{
        Category = "portable-node"
        Label    = "node.exe"
        Path     = $nodeExePath
        Exists   = (Test-Path -LiteralPath $nodeExePath -PathType Leaf)
        Required = $true
    })

    $launcherPath = Join-Path $PortableDir "karta-core-launcher.exe"
    if (Test-Path -LiteralPath $launcherPath -PathType Leaf) {
        [void]$items.Add([PSCustomObject]@{
            Category = "launcher-wrapper"
            Label    = "karta-core-launcher.exe"
            Path     = $launcherPath
            Exists   = $true
            Required = $false
        })
    }

    $hostFound = Resolve-FirstExistingPath @(
        (Join-Path $PortableDir "native\karta-native-host.exe"),
        (Join-Path $Root "target\release\karta-native-host.exe"),
        (Join-Path $Root "target\debug\karta-native-host.exe")
    )
    [void]$items.Add([PSCustomObject]@{
        Category = "native-host"
        Label    = "karta-native-host.exe"
        Path     = if ($hostFound) { $hostFound } else { Join-Path $PortableDir "native\karta-native-host.exe" }
        Exists   = [bool]$hostFound
        Required = $true
    })

    $addonFound = Resolve-FirstExistingPath @(
        (Join-Path $PortableDir "native\karta-native.node"),
        (Join-Path $Root "native\addon\karta-native.node")
    )
    [void]$items.Add([PSCustomObject]@{
        Category = "native-addon"
        Label    = "karta-native.node"
        Path     = if ($addonFound) { $addonFound } else { Join-Path $PortableDir "native\karta-native.node" }
        Exists   = [bool]$addonFound
        Required = $true
    })

    $installerFound = $false
    $msiDir = Join-Path $TauriDir "bundle\msi"
    if (Test-Path -LiteralPath $msiDir -PathType Container) {
        $msiFiles = Get-ChildItem -LiteralPath $msiDir -Filter "*.msi" -File -ErrorAction SilentlyContinue
        foreach ($f in $msiFiles) {
            $installerFound = $true
            [void]$items.Add([PSCustomObject]@{
                Category = "installer-msi"
                Label    = $f.Name
                Path     = $f.FullName
                Exists   = $true
                Required = $true
            })
        }
    }

    $nsisDir = Join-Path $TauriDir "bundle\nsis"
    if (Test-Path -LiteralPath $nsisDir -PathType Container) {
        $nsisFiles = Get-ChildItem -LiteralPath $nsisDir -Filter "*.exe" -File -ErrorAction SilentlyContinue
        foreach ($f in $nsisFiles) {
            $installerFound = $true
            [void]$items.Add([PSCustomObject]@{
                Category = "installer-nsis"
                Label    = $f.Name
                Path     = $f.FullName
                Exists   = $true
                Required = $true
            })
        }
    }

    if (-not $installerFound) {
        [void]$items.Add([PSCustomObject]@{
            Category = "installer"
            Label    = "bundle/(msi/*.msi | nsis/*.exe)"
            Path     = Join-Path $TauriDir "bundle\msi\*.msi"
            Exists   = $false
            Required = $true
        })
    }

    foreach ($extra in $AdditionalFiles) {
        if ([string]::IsNullOrWhiteSpace($extra)) { continue }
        $exists = Test-Path -LiteralPath $extra -PathType Leaf
        [void]$items.Add([PSCustomObject]@{
            Category = "extra"
            Label    = (Split-Path -Leaf $extra)
            Path     = $extra
            Exists   = $exists
            Required = $true
        })
    }

    return ,$items.ToArray()
}

function Test-PortableManifest {
    param([string]$PortableDir)

    $manifestPath = Join-Path $PortableDir "bundle-manifest.json"
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        return [PSCustomObject]@{
            Found        = $false
            Valid        = $false
            PortableNode = $false
            NodeSea      = $true
            FileCount    = 0
            Message      = "bundle-manifest.json not staged yet at $manifestPath"
        }
    }

    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $portableOk = ($manifest.portableNode -eq $true) -and ($manifest.nodeSea -eq $false)
    if (-not $portableOk) {
        throw "Invalid bundle-manifest.json: expected portableNode=true and nodeSea=false (§8 forbids Node SEA)."
    }

    return [PSCustomObject]@{
        Found        = $true
        Valid        = $true
        PortableNode = $manifest.portableNode
        NodeSea      = $manifest.nodeSea
        FileCount    = @($manifest.files).Count
        Version      = $manifest.version
        NodeVersion  = $manifest.nodeVersion
        Message      = "Valid portable-Node manifest (version=$($manifest.version), node=$($manifest.nodeVersion), files=$(@($manifest.files).Count))"
    }
}

function Invoke-SignToolFile {
    param(
        [string]$Tool,
        [string]$FilePath,
        [string[]]$SigningArgs
    )

    $ext = [System.IO.Path]::GetExtension($FilePath).ToLowerInvariant()
    $useTempDllAlias = ($ext -eq ".node")
    $targetToSign = $FilePath
    $aliasPath = $null

    # signtool.exe identifies PE DLLs by extension on older Windows SDKs;
    # temporarily signing a sibling .dll copy for .node files keeps PE Authenticode reliable.
    if ($useTempDllAlias) {
        $aliasPath = "$FilePath.signing-tmp.dll"
        Copy-Item -LiteralPath $FilePath -Destination $aliasPath -Force
        $targetToSign = $aliasPath
    }

    try {
        $allArgs = @("sign") + $SigningArgs + @($targetToSign)
        & $Tool @allArgs
        if ($LASTEXITCODE -ne 0) {
            throw "signtool.exe failed (exit $LASTEXITCODE) while signing '$FilePath'."
        }

        if ($useTempDllAlias -and $aliasPath) {
            Move-Item -LiteralPath $aliasPath -Destination $FilePath -Force
            $aliasPath = $null
        }
    } finally {
        if ($aliasPath -and (Test-Path -LiteralPath $aliasPath -PathType Leaf)) {
            Remove-Item -LiteralPath $aliasPath -Force -ErrorAction SilentlyContinue
        }
    }
}

function Resolve-SigningMode {
    if ($SelfSignedTest) {
        return "SelfSignedTest"
    }
    if ($AzureTrustedSigning) {
        return "AzureTrustedSigning"
    }
    if (-not [string]::IsNullOrWhiteSpace($CertThumbprint)) {
        return "CertStore"
    }
    if (-not [string]::IsNullOrWhiteSpace($env:KARTA_SIGN_PFX_PATH) -or -not [string]::IsNullOrWhiteSpace($env:KARTA_SIGN_PFX_BASE64)) {
        return "PfxEnv"
    }
    return "Unconfigured"
}

$resolvedSignTool = Find-SignTool -ExplicitPath $SignToolPath
$inventory = Get-SigningInventory -Root $RepoRoot -PortableDir $PortableCoreDir -TauriDir $TauriReleaseDir -AdditionalFiles $ExtraFiles
$manifestInfo = Test-PortableManifest -PortableDir $PortableCoreDir
$signingMode = Resolve-SigningMode

Write-Host "Karta Windows Code Signing Pipeline (§8 & §10)"
Write-Host "  Mode:             $signingMode$(if ($DryRun) { ' (DRY RUN)' } else { '' })"
Write-Host "  SignTool:         $(if ($resolvedSignTool) { $resolvedSignTool } else { 'NOT FOUND (install Windows 10/11 SDK)' })"
Write-Host "  Timestamp URL:    $TimestampUrl (RFC 3161 /fd SHA256 /td SHA256)"
Write-Host "  Manifest Check:   $($manifestInfo.Message)"
Write-Host ""
Write-Host "Artifact Inventory:"
foreach ($item in $inventory) {
    $statusTag = if ($item.Exists) { "[PRESENT]" } else { "[MISSING]" }
    Write-Host ("  {0} {1,-28} -> {2}" -f $statusTag, $item.Label, $item.Path)
}
Write-Host ""

if ($StrictInventory) {
    $missingRequired = @($inventory | Where-Object { $_.Required -and (-not $_.Exists) })
    if ($missingRequired.Count -gt 0) {
        $missingLabels = ($missingRequired | ForEach-Object { $_.Label }) -join ", "
        throw "StrictInventory enabled and required signing artifact(s) are missing: $missingLabels"
    }
}

if ($DryRun) {
    if ($AzureTrustedSigning) {
        $dlib = if (-not [string]::IsNullOrWhiteSpace($AzureDlibPath)) { $AzureDlibPath } else { $env:KARTA_AZURE_SIGNING_DLIB }
        $meta = if (-not [string]::IsNullOrWhiteSpace($AzureMetadataPath)) { $AzureMetadataPath } else { $env:KARTA_AZURE_SIGNING_METADATA }
        Write-Host "Azure Trusted Signing DryRun Hook:"
        Write-Host "  Dlib:             $(if ($dlib) { $dlib } else { '(set -AzureDlibPath or KARTA_AZURE_SIGNING_DLIB)' })"
        Write-Host "  Metadata JSON:    $(if ($meta) { $meta } else { '(set -AzureMetadataPath or KARTA_AZURE_SIGNING_METADATA)' })"
        Write-Host "  Endpoint:         $(if ($env:KARTA_AZURE_SIGNING_ENDPOINT) { $env:KARTA_AZURE_SIGNING_ENDPOINT } else { '(set KARTA_AZURE_SIGNING_ENDPOINT)' })"
        Write-Host "  Account:          $(if ($env:KARTA_AZURE_SIGNING_ACCOUNT) { $env:KARTA_AZURE_SIGNING_ACCOUNT } else { '(set KARTA_AZURE_SIGNING_ACCOUNT)' })"
        Write-Host "  Cert Profile:     $(if ($env:KARTA_AZURE_SIGNING_CERT_PROFILE) { $env:KARTA_AZURE_SIGNING_CERT_PROFILE } else { '(set KARTA_AZURE_SIGNING_CERT_PROFILE)' })"
    }

    $presentCount = @($inventory | Where-Object { $_.Exists }).Count
    Write-Host "DryRun validation complete: $presentCount / $($inventory.Count) artifact target(s) present; zero files modified."
    exit 0
}

if (-not $resolvedSignTool) {
    throw "signtool.exe was not found. Install the Windows 10/11 SDK or pass -SignToolPath."
}

if ($SelfSignedTest) {
    $sampleTarget = $inventory | Where-Object { $_.Exists -and ($_.Path -match '\.(exe|dll)$') } | Select-Object -First 1
    if (-not $sampleTarget) {
        $sampleTarget = $inventory | Where-Object { $_.Exists } | Select-Object -First 1
    }
    if (-not $sampleTarget) {
        throw "SelfSignedTest could not find any existing staged binary to copy for scratch signing. Run build-portable-core.mjs first."
    }

    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("karta-selfsign-test-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

    $certThumb = $null
    try {
        $scratchName = "scratch-" + (Split-Path -Leaf $sampleTarget.Path)
        $scratchFile = Join-Path $tempDir $scratchName
        Copy-Item -LiteralPath $sampleTarget.Path -Destination $scratchFile -Force

        # Create an ephemeral self-signed CodeSigning certificate, export to temp PFX,
        # and IMMEDIATELY purge from Cert:\CurrentUser\My so no machine residue remains.
        $cert = New-SelfSignedCertificate `
            -Type CodeSigningCert `
            -Subject "CN=Karta Ephemeral SelfSigned Test" `
            -CertStoreLocation "Cert:\CurrentUser\My" `
            -KeyAlgorithm RSA `
            -KeyLength 2048 `
            -HashAlgorithm SHA256 `
            -NotAfter (Get-Date).AddMinutes(30)

        $certThumb = $cert.Thumbprint
        $rngBytes = New-Object byte[] 18
        $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        try {
            $rng.GetBytes($rngBytes)
        } finally {
            $rng.Dispose()
        }
        $ephemeralPassword = [Convert]::ToBase64String($rngBytes)
        $securePwd = ConvertTo-SecureString -String $ephemeralPassword -Force -AsPlainText

        $pfxPath = Join-Path $tempDir "ephemeral-test.pfx"
        Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $securePwd | Out-Null

        # Remove immediately from CurrentUser\My store before signing scratch copy via PFX.
        Remove-Item -LiteralPath ("Cert:\CurrentUser\My\$certThumb") -Force -ErrorAction SilentlyContinue

        $signArgs = @(
            "/f", $pfxPath,
            "/p", $ephemeralPassword,
            "/fd", "SHA256",
            "/d", "Karta Ephemeral Self-Signed Test"
        )
        Invoke-SignToolFile -Tool $resolvedSignTool -FilePath $scratchFile -SigningArgs $signArgs

        # Verify Authenticode signature on the scratch copy.
        $verifyTarget = $scratchFile
        $verifyAlias = $null
        if ([System.IO.Path]::GetExtension($scratchFile).ToLowerInvariant() -eq ".node") {
            $verifyAlias = "$scratchFile.verify.dll"
            Copy-Item -LiteralPath $scratchFile -Destination $verifyAlias -Force
            $verifyTarget = $verifyAlias
        }
        $sig = Get-AuthenticodeSignature -FilePath $verifyTarget
        if (-not $sig -or (-not $sig.SignerCertificate)) {
            throw "SelfSignedTest verification failed: SignerCertificate is null on '$scratchFile'."
        }
        if ($sig.SignerCertificate.Thumbprint -ne $certThumb) {
            throw "SelfSignedTest verification failed: thumbprint mismatch ($($sig.SignerCertificate.Thumbprint) != $certThumb)."
        }
        if ($sig.Status -eq "NotSigned" -or $sig.Status -eq "HashMismatch") {
            throw "SelfSignedTest verification failed with status: $($sig.Status) ($($sig.StatusMessage))."
        }

        Write-Host "SelfSignedTest PASSED:"
        Write-Host "  Scratch Artifact: $scratchName (source: $($sampleTarget.Label))"
        Write-Host "  Signer Subject:   $($sig.SignerCertificate.Subject)"
        Write-Host "  Thumbprint:       $($sig.SignerCertificate.Thumbprint)"
        Write-Host "  Auth Status:      $($sig.Status) (expected for untrusted ephemeral root)"
    } finally {
        if ($certThumb) {
            $storePath = "Cert:\CurrentUser\My\$certThumb"
            if (Test-Path -LiteralPath $storePath) {
                Remove-Item -LiteralPath $storePath -Force -ErrorAction SilentlyContinue
            }
        }
        if (Test-Path -LiteralPath $tempDir) {
            Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    Write-Host "SelfSignedTest cleanup complete (zero machine certificate or temp residue)."
    exit 0
}

$targetsToSign = @($inventory | Where-Object { $_.Exists })
if ($targetsToSign.Count -eq 0) {
    throw "No signable artifacts found. Stage dist/portable-core or build Tauri release binaries first."
}

$ephemeralPfxFile = $null
try {
    $baseSignArgs = @()

    if ($signingMode -eq "PfxEnv") {
        $pfxFile = $env:KARTA_SIGN_PFX_PATH
        if ([string]::IsNullOrWhiteSpace($pfxFile)) {
            $ephemeralPfxFile = Join-Path ([System.IO.Path]::GetTempPath()) ("karta-sign-" + [Guid]::NewGuid().ToString("N") + ".pfx")
            $rawBytes = [Convert]::FromBase64String($env:KARTA_SIGN_PFX_BASE64)
            [System.IO.File]::WriteAllBytes($ephemeralPfxFile, $rawBytes)
            $pfxFile = $ephemeralPfxFile
        }
        if (-not (Test-Path -LiteralPath $pfxFile -PathType Leaf)) {
            throw "PFX certificate file not found: $pfxFile"
        }
        $baseSignArgs = @("/f", $pfxFile)
        if (-not [string]::IsNullOrWhiteSpace($env:KARTA_SIGN_PFX_PASSWORD)) {
            $baseSignArgs += @("/p", $env:KARTA_SIGN_PFX_PASSWORD)
        }
    } elseif ($signingMode -eq "CertStore") {
        $baseSignArgs = @("/sha1", $CertThumbprint, "/s", $CertStoreName)
        if ($CertMachineStore) {
            $baseSignArgs += "/sm"
        }
    } elseif ($signingMode -eq "AzureTrustedSigning") {
        $dlib = if (-not [string]::IsNullOrWhiteSpace($AzureDlibPath)) { $AzureDlibPath } else { $env:KARTA_AZURE_SIGNING_DLIB }
        $meta = if (-not [string]::IsNullOrWhiteSpace($AzureMetadataPath)) { $AzureMetadataPath } else { $env:KARTA_AZURE_SIGNING_METADATA }
        if ([string]::IsNullOrWhiteSpace($dlib) -or (-not (Test-Path -LiteralPath $dlib -PathType Leaf))) {
            throw "Azure Trusted Signing requires -AzureDlibPath (or KARTA_AZURE_SIGNING_DLIB) pointing to Azure.CodeSigning.Dlib.dll."
        }
        if ([string]::IsNullOrWhiteSpace($meta) -or (-not (Test-Path -LiteralPath $meta -PathType Leaf))) {
            throw "Azure Trusted Signing requires -AzureMetadataPath (or KARTA_AZURE_SIGNING_METADATA) pointing to metadata.json."
        }
        $baseSignArgs = @("/v", "/dlib", $dlib, "/dmdf", $meta)
    } else {
        throw "No signing credentials configured. Provide KARTA_SIGN_PFX_PATH/BASE64, -CertThumbprint, -AzureTrustedSigning, -DryRun, or -SelfSignedTest."
    }

    $fullSignArgs = $baseSignArgs + @(
        "/fd", "SHA256",
        "/td", "SHA256",
        "/tr", $TimestampUrl,
        "/d", "Karta Desktop Agent",
        "/du", "https://github.com/AnviktaLabs/karta"
    )

    foreach ($target in $targetsToSign) {
        Write-Host "Signing $($target.Label) ($($target.Path))..."
        Invoke-SignToolFile -Tool $resolvedSignTool -FilePath $target.Path -SigningArgs $fullSignArgs
    }

    Write-Host "Successfully signed $($targetsToSign.Count) artifact(s)."
} finally {
    if ($ephemeralPfxFile -and (Test-Path -LiteralPath $ephemeralPfxFile -PathType Leaf)) {
        Remove-Item -LiteralPath $ephemeralPfxFile -Force -ErrorAction SilentlyContinue
    }
}
