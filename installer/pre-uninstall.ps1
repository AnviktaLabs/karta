<#
.SYNOPSIS
    Karta pre-uninstall hook (Architecture v6.1 §1.1, §1.3, §10).

.DESCRIPTION
    PowerShell 5.1 compatible uninstall cleanup hook:
      1. Signals Karta Core's named Win32 stop event (Local\karta-stop-default) for
         graceful shutdown, waits up to 2 seconds, then stops any remaining Karta
         Core / native-host processes owned by the install directory.
      2. Unregisters the KartaCore Windows Task Scheduler logon task.
      3. Preserves user data (%APPDATA%\Karta) by default unless -PurgeUserData is
         explicitly supplied.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = "",
    [string]$ConfigDir = "",
    [string]$TaskName = "KartaCore",
    [string]$StopEventName = "Local\karta-stop-default",
    [int]$GracefulTimeoutMs = 2000,
    [switch]$PurgeUserData,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($ConfigDir)) {
    if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
        $ConfigDir = Join-Path $env:APPDATA "Karta"
    } else {
        $ConfigDir = Join-Path $HOME "AppData\Roaming\Karta"
    }
} else {
    $ConfigDir = [System.IO.Path]::GetFullPath($ConfigDir)
}

function Invoke-SignalStopEvent {
    param([string]$EventName)

    try {
        $handle = [System.Threading.EventWaitHandle]::OpenExisting($EventName)
        try {
            [void]$handle.Set()
            return $true
        } finally {
            $handle.Dispose()
        }
    } catch [System.Threading.WaitHandleCannotBeOpenedException] {
        return $false
    } catch {
        Write-Warning "Could not signal stop event '$EventName': $($_.Exception.Message)"
        return $false
    }
}

function Get-RunningKartaProcesses {
    param([string]$RootDir)

    $normalizedRoot = if (-not [string]::IsNullOrWhiteSpace($RootDir)) {
        [System.IO.Path]::GetFullPath($RootDir).TrimEnd('\').ToLowerInvariant() + '\'
    } else {
        ""
    }

    $found = New-Object System.Collections.ArrayList
    $procs = Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe' OR Name='karta-native-host.exe' OR Name='karta-app.exe'" -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
        $exe = if ($p.ExecutablePath) { ([string]$p.ExecutablePath).ToLowerInvariant() } else { "" }
        $cmd = if ($p.CommandLine) { ([string]$p.CommandLine).ToLowerInvariant() } else { "" }
        $matchesRoot = [string]::IsNullOrWhiteSpace($normalizedRoot) -or $exe.StartsWith($normalizedRoot)

        if ($p.Name -eq "karta-native-host.exe" -or $p.Name -eq "karta-app.exe") {
            if ($matchesRoot) { [void]$found.Add($p) }
            continue
        }

        if ($p.Name -eq "node.exe" -and $cmd -match 'core\.mjs' -and $cmd -match '\bdaemon\b' -and $matchesRoot) {
            [void]$found.Add($p)
        }
    }

    return ,$found.ToArray()
}

Write-Host "Karta Pre-Uninstall Cleanup (§1.1, §1.3, §10)"
Write-Host "  Task Name:       $TaskName"
Write-Host "  Stop Event:      $StopEventName"
Write-Host "  Config Dir:      $ConfigDir (PurgeUserData=$([bool]$PurgeUserData))"
if ($DryRun) {
    Write-Host "  Mode:            DRY RUN (no processes, tasks, or files will be modified)"
}

Write-Host ""
Write-Host "1. Stopping Karta Core & Native Host:"
if ($DryRun) {
    Write-Host "   [DryRun] Would signal '$StopEventName' and wait up to ${GracefulTimeoutMs}ms for clean shutdown."
} else {
    $signaled = Invoke-SignalStopEvent -EventName $StopEventName
    if ($signaled) {
        Write-Host "   Signaled graceful stop event '$StopEventName'."
    } else {
        Write-Host "   Stop event '$StopEventName' not active (Karta Core daemon not running)."
    }

    $deadline = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(200, $GracefulTimeoutMs))
    $remaining = Get-RunningKartaProcesses -RootDir $InstallDir
    while ($remaining.Count -gt 0 -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 150
        $remaining = Get-RunningKartaProcesses -RootDir $InstallDir
    }

    if ($remaining.Count -gt 0) {
        Write-Host "   Stopping $($remaining.Count) remaining Karta process(es) after ${GracefulTimeoutMs}ms graceful window..."
        foreach ($proc in $remaining) {
            try {
                Stop-Process -Id ([int]$proc.ProcessId) -Force -ErrorAction SilentlyContinue
            } catch {
                # Process may have already exited as Core's Job Object closed.
            }
        }
    } else {
        Write-Host "   All Karta processes stopped cleanly (0 orphans)."
    }
}

Write-Host ""
Write-Host "2. Unregistering Task Scheduler Logon Task:"
if ($DryRun) {
    Write-Host "   [DryRun] Would unregister scheduled task '\$TaskName' via schtasks /Delete /TN $TaskName /F."
} else {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = & schtasks.exe /Delete /TN $TaskName /F 2>&1
        $delCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($delCode -eq 0) {
        Write-Host "   Removed scheduled task '\$TaskName'."
    } else {
        $text = ($out | Out-String)
        if ($text -match 'cannot find|does not exist') {
            Write-Host "   Scheduled task '\$TaskName' was not registered."
        } else {
            Write-Warning "schtasks /Delete returned exit code ${delCode}: $text"
        }
    }
}

# Preserve %APPDATA%\Karta unless -PurgeUserData is explicitly set.
Write-Host ""
Write-Host "3. User Configuration & Models Directory:"
if (-not $PurgeUserData) {
    Write-Host "   Preserving user data directory at $ConfigDir (pass -PurgeUserData to remove)."
} else {
    $resolvedConfig = [System.IO.Path]::GetFullPath($ConfigDir).TrimEnd('\')
    $leafName = Split-Path -Leaf $resolvedConfig
    if ([string]::IsNullOrWhiteSpace($leafName) -or ($leafName -notmatch 'karta')) {
        throw "Refusing to purge '$resolvedConfig': directory name must contain 'karta' as a safety guard."
    }
    if ($DryRun) {
        Write-Host "   [DryRun] Would remove user data directory '$resolvedConfig'."
    } elseif (Test-Path -LiteralPath $resolvedConfig -PathType Container) {
        Remove-Item -LiteralPath $resolvedConfig -Recurse -Force
        Write-Host "   Removed user data directory '$resolvedConfig'."
    } else {
        Write-Host "   User data directory '$resolvedConfig' does not exist."
    }
}

Write-Host ""
Write-Host "Pre-uninstall cleanup complete."
exit 0
