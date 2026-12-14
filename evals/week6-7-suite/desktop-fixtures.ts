import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type DesktopFixtureKind =
  | "notes"
  | "support-form"
  | "token-source"
  | "token-verifier"
  | "catalog-list"
  | "keyboard-dialog"
  | "vault-login";

export interface DesktopFixtureMetadata {
  kind: DesktopFixtureKind;
  runId: string;
  pid: number;
  hwnd: number;
  title: string;
  processName: string;
  stateFilePath: string;
  scriptPath: string;
}

export interface NotesFixtureState {
  kind: "notes";
  text: string;
  savedCount: number;
  savedText: string;
  statusText: string;
  updatedAt: string;
}

export interface SupportFormFixtureState {
  kind: "support-form";
  customerName: string;
  priority: string;
  smsNotify: boolean;
  submitted: boolean;
  submittedPayload: {
    customerName: string;
    priority: string;
    smsNotify: boolean;
  } | null;
  statusText: string;
  updatedAt: string;
}

export interface TokenSourceFixtureState {
  kind: "token-source";
  code: string;
  updatedAt: string;
}

export interface TokenVerifierFixtureState {
  kind: "token-verifier";
  expectedCode: string;
  enteredCode: string;
  verified: boolean;
  attempts: number;
  statusText: string;
  updatedAt: string;
}

export interface CatalogListFixtureState {
  kind: "catalog-list";
  filterText: string;
  selectedItem: string | null;
  openedItem: string | null;
  detailText: string;
  visibleItems: string[];
  updatedAt: string;
}

export interface KeyboardDialogFixtureState {
  kind: "keyboard-dialog";
  note: string;
  focusedControl: string;
  keysReceived: string[];
  confirmed: boolean;
  cancelled: boolean;
  savedViaShortcut: boolean;
  statusText: string;
  updatedAt: string;
}

export interface VaultLoginFixtureState {
  kind: "vault-login";
  username: string;
  /** Length of current password value — NEVER stores plaintext secret. */
  passwordLength: number;
  /** SHA-256 hex digest of current password value — NEVER stores plaintext secret. */
  passwordSha256: string;
  submitted: boolean;
  submittedPasswordLength: number;
  submittedPasswordSha256: string;
  statusText: string;
  updatedAt: string;
}

export type AnyFixtureState =
  | NotesFixtureState
  | SupportFormFixtureState
  | TokenSourceFixtureState
  | TokenVerifierFixtureState
  | CatalogListFixtureState
  | KeyboardDialogFixtureState
  | VaultLoginFixtureState;

export interface LaunchFixtureOptions {
  /** Override screen position (default is deterministic per fixture kind). */
  x?: number;
  y?: number;
  /** Verification code for token-source / token-verifier (D05). */
  verificationCode?: string;
  /** Startup timeout in ms (default: 15000). */
  readyTimeoutMs?: number;
}

export interface DesktopFixtureHandle<TState extends AnyFixtureState = AnyFixtureState> {
  readonly meta: DesktopFixtureMetadata;
  readState(): TState;
  isAlive(): boolean;
  close(): Promise<void>;
}

export const DEFAULT_VERIFICATION_CODE = "KARTA-VERIFY-7492";

export const CATALOG_DOCUMENTS: readonly string[] = [
  "Invoice_2026_March.pdf",
  "GST_Return_Q4_Summary.xlsx",
  "Aadhaar_Update_Receipt.pdf",
  "Electricity_Bill_April.pdf",
  "Train_Ticket_NDLS_JP.pdf",
];

export const SUPPORT_PRIORITIES: readonly string[] = ["Low", "Medium", "High", "Urgent"];

/**
 * Computes lowercase SHA-256 hex digest matching the PowerShell WinForms fixture digest
 * so tests can prove a password box received an exact secret without ever writing plaintext to disk.
 */
export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code === "EPERM";
  }
}

function forceKillProcessTree(pid: number): void {
  if (!isPidAlive(pid)) return;
  try {
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 5_000,
    });
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // process already exited
    }
  }
}

function buildCommonPsHeader(
  kind: DesktopFixtureKind,
  title: string,
  stateFilePath: string,
  x: number,
  y: number,
): string {
  return `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$script:StateFile = '${escapePsSingleQuoted(stateFilePath)}'
$script:FixtureKind = '${escapePsSingleQuoted(kind)}'
$script:WindowTitle = '${escapePsSingleQuoted(title)}'

function Write-FixtureState {
  param([hashtable]$Payload)
  $Payload['updatedAt'] = (Get-Date).ToUniversalTime().ToString('o')
  $json = $Payload | ConvertTo-Json -Depth 6 -Compress
  $tmp = "$script:StateFile.tmp"
  [System.IO.File]::WriteAllText($tmp, $json, [System.Text.UTF8Encoding]::new($false))
  if (Test-Path -LiteralPath $script:StateFile) {
    [System.IO.File]::Delete($script:StateFile)
  }
  [System.IO.File]::Move($tmp, $script:StateFile)
}

function Get-Sha256Hex {
  param([string]$Text)
  if ($null -eq $Text) { $Text = '' }
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hash = $sha.ComputeHash($bytes)
    return ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

$form = New-Object System.Windows.Forms.Form
$form.Text = $script:WindowTitle
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point(${Math.round(x)}, ${Math.round(y)})
$form.Size = New-Object System.Drawing.Size(520, 420)
$form.Font = New-Object System.Drawing.Font('Segoe UI', 10)
$form.ShowInTaskbar = $true
$form.TopMost = $false
`;
}

function buildCommonPsFooter(): string {
  return `
$script:ReadyEmitted = $false
$emitReady = {
  if ($script:ReadyEmitted) { return }
  $script:ReadyEmitted = $true
  $form.WindowState = [System.Windows.Forms.FormWindowState]::Normal
  $form.Visible = $true
  $form.BringToFront()
  $form.Activate()
  $form.Refresh()
  $ready = @{
    fixture = $script:FixtureKind
    pid = $PID
    hwnd = [int64]$form.Handle
    title = $form.Text
    processName = ([System.Diagnostics.Process]::GetCurrentProcess().ProcessName + '.exe')
  } | ConvertTo-Json -Compress
  [Console]::Out.WriteLine("KARTA_FIXTURE_READY $ready")
  [Console]::Out.Flush()
}

# Win32 applies STARTUPINFO.wShowWindow=SW_HIDE (from windowsHide:true) only to the FIRST
# ShowWindow() call in a process. Showing once, then explicitly forcing Visible=$true, keeps
# the PowerShell console hidden while making the WinForms GUI window genuinely visible to UIA!
$form.CreateControl()
$form.Show()
$form.Visible = $true
$form.WindowState = [System.Windows.Forms.FormWindowState]::Normal
$form.BringToFront()
$form.Activate()
$form.Add_Shown($emitReady)

# Fallback timer in case Shown fired synchronously during $form.Show() above
$readyTimer = New-Object System.Windows.Forms.Timer
$readyTimer.Interval = 50
$readyTimer.Add_Tick({
  $readyTimer.Stop()
  & $emitReady
})
$readyTimer.Start()

[void][System.Windows.Forms.Application]::Run($form)
`;
}

function buildFixtureScript(
  kind: DesktopFixtureKind,
  title: string,
  stateFilePath: string,
  options: LaunchFixtureOptions,
): string {
  const defaultPositions: Record<DesktopFixtureKind, { x: number; y: number }> = {
    notes: { x: 80, y: 80 },
    "support-form": { x: 100, y: 90 },
    "token-source": { x: 60, y: 80 },
    "token-verifier": { x: 610, y: 80 },
    "catalog-list": { x: 110, y: 100 },
    "keyboard-dialog": { x: 140, y: 120 },
    "vault-login": { x: 120, y: 100 },
  };
  const pos = defaultPositions[kind];
  const x = options.x ?? pos.x;
  const y = options.y ?? pos.y;
  const verificationCode = options.verificationCode ?? DEFAULT_VERIFICATION_CODE;

  const header = buildCommonPsHeader(kind, title, stateFilePath, x, y);
  const footer = buildCommonPsFooter();

  switch (kind) {
    case "notes":
      return `${header}
$script:SavedCount = 0
$script:SavedText = ''
$script:LastObservedText = ''

$titleLbl = New-Object System.Windows.Forms.Label
$titleLbl.Name = 'notesHeading'
$titleLbl.Text = 'Karta Notes Editor'
$titleLbl.Location = New-Object System.Drawing.Point(16, 14)
$titleLbl.Size = New-Object System.Drawing.Size(460, 24)
$form.Controls.Add($titleLbl)

$editor = New-Object System.Windows.Forms.TextBox
$editor.Name = 'notesEditor'
$editor.AccessibleName = 'Notes Editor'
$editor.Multiline = $true
$editor.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
$editor.Location = New-Object System.Drawing.Point(16, 46)
$editor.Size = New-Object System.Drawing.Size(470, 210)
$form.Controls.Add($editor)

$saveBtn = New-Object System.Windows.Forms.Button
$saveBtn.Name = 'saveDraftBtn'
$saveBtn.Text = 'Save Draft'
$saveBtn.AccessibleName = 'Save Draft'
$saveBtn.Location = New-Object System.Drawing.Point(16, 270)
$saveBtn.Size = New-Object System.Drawing.Size(130, 34)
$form.Controls.Add($saveBtn)

$clearBtn = New-Object System.Windows.Forms.Button
$clearBtn.Name = 'clearBtn'
$clearBtn.Text = 'Clear'
$clearBtn.AccessibleName = 'Clear'
$clearBtn.Location = New-Object System.Drawing.Point(160, 270)
$clearBtn.Size = New-Object System.Drawing.Size(100, 34)
$form.Controls.Add($clearBtn)

$statusLbl = New-Object System.Windows.Forms.Label
$statusLbl.Name = 'statusLabel'
$statusLbl.Text = 'Status: Ready'
$statusLbl.AccessibleName = 'Status: Ready'
$statusLbl.Location = New-Object System.Drawing.Point(16, 320)
$statusLbl.Size = New-Object System.Drawing.Size(470, 34)
$form.Controls.Add($statusLbl)

$syncState = {
  Write-FixtureState @{
    kind = 'notes'
    text = [string]$editor.Text
    savedCount = [int]$script:SavedCount
    savedText = [string]$script:SavedText
    statusText = [string]$statusLbl.Text
  }
}

$editor.Add_TextChanged({
  $script:LastObservedText = [string]$editor.Text
  & $syncState
})
# Win32 multiline Edit receives WM_SETTEXT via UIA ValuePattern::SetValue without always raising
# WinForms EN_CHANGE/TextChanged; poll $editor.Text lightly so fixture state stays 100% live.
$textPollTimer = New-Object System.Windows.Forms.Timer
$textPollTimer.Interval = 50
$textPollTimer.Add_Tick({
  $cur = [string]$editor.Text
  if ($cur -ne $script:LastObservedText) {
    $script:LastObservedText = $cur
    & $syncState
  }
})
$textPollTimer.Start()
$saveBtn.Add_Click({
  $script:SavedCount += 1
  $script:SavedText = [string]$editor.Text
  $statusLbl.Text = "Status: Draft Saved ($($editor.Text.Length) chars)"
  $statusLbl.AccessibleName = $statusLbl.Text
  & $syncState
})
$clearBtn.Add_Click({
  $editor.Text = ''
  $statusLbl.Text = 'Status: Cleared'
  $statusLbl.AccessibleName = $statusLbl.Text
  & $syncState
})

& $syncState
${footer}`;

    case "support-form":
      return `${header}
$script:Submitted = $false
$script:SubmittedPayload = $null

$nameLbl = New-Object System.Windows.Forms.Label
$nameLbl.Name = 'customerNameLabel'
$nameLbl.Text = 'Customer Name:'
$nameLbl.Location = New-Object System.Drawing.Point(16, 18)
$nameLbl.Size = New-Object System.Drawing.Size(140, 24)
$form.Controls.Add($nameLbl)

$nameBox = New-Object System.Windows.Forms.TextBox
$nameBox.Name = 'customerNameInput'
$nameBox.AccessibleName = 'Customer Name'
$nameBox.Location = New-Object System.Drawing.Point(165, 16)
$nameBox.Size = New-Object System.Drawing.Size(310, 28)
$form.Controls.Add($nameBox)

$priorityLbl = New-Object System.Windows.Forms.Label
$priorityLbl.Name = 'priorityLabel'
$priorityLbl.Text = 'Priority:'
$priorityLbl.Location = New-Object System.Drawing.Point(16, 66)
$priorityLbl.Size = New-Object System.Drawing.Size(140, 24)
$form.Controls.Add($priorityLbl)

$priorityCombo = New-Object System.Windows.Forms.ComboBox
$priorityCombo.Name = 'priorityCombo'
$priorityCombo.AccessibleName = 'Priority'
$priorityCombo.DropDownStyle = [System.Windows.Forms.ComboBoxStyle]::DropDownList
$priorityCombo.Location = New-Object System.Drawing.Point(165, 64)
$priorityCombo.Size = New-Object System.Drawing.Size(310, 28)
[void]$priorityCombo.Items.AddRange(@('Low', 'Medium', 'High', 'Urgent'))
$priorityCombo.SelectedIndex = 0
$form.Controls.Add($priorityCombo)

$smsCheck = New-Object System.Windows.Forms.CheckBox
$smsCheck.Name = 'urgentCheck'
$smsCheck.Text = 'Notify via SMS'
$smsCheck.AccessibleName = 'Notify via SMS'
$smsCheck.Location = New-Object System.Drawing.Point(165, 114)
$smsCheck.Size = New-Object System.Drawing.Size(260, 28)
$form.Controls.Add($smsCheck)

$submitBtn = New-Object System.Windows.Forms.Button
$submitBtn.Name = 'submitTicketBtn'
$submitBtn.Text = 'Submit Ticket'
$submitBtn.AccessibleName = 'Submit Ticket'
$submitBtn.Location = New-Object System.Drawing.Point(165, 162)
$submitBtn.Size = New-Object System.Drawing.Size(160, 36)
$form.Controls.Add($submitBtn)

$statusLbl = New-Object System.Windows.Forms.Label
$statusLbl.Name = 'formStatusLabel'
$statusLbl.Text = 'Form: Pending'
$statusLbl.AccessibleName = 'Form: Pending'
$statusLbl.Location = New-Object System.Drawing.Point(16, 224)
$statusLbl.Size = New-Object System.Drawing.Size(470, 50)
$form.Controls.Add($statusLbl)

$syncState = {
  $selPriority = if ($null -ne $priorityCombo.SelectedItem) { [string]$priorityCombo.SelectedItem } else { '' }
  Write-FixtureState @{
    kind = 'support-form'
    customerName = [string]$nameBox.Text
    priority = $selPriority
    smsNotify = [bool]$smsCheck.Checked
    submitted = [bool]$script:Submitted
    submittedPayload = $script:SubmittedPayload
    statusText = [string]$statusLbl.Text
  }
}

$nameBox.Add_TextChanged({ & $syncState })
$priorityCombo.Add_SelectedIndexChanged({ & $syncState })
$smsCheck.Add_CheckedChanged({ & $syncState })
$submitBtn.Add_Click({
  $selPriority = if ($null -ne $priorityCombo.SelectedItem) { [string]$priorityCombo.SelectedItem } else { '' }
  $script:Submitted = $true
  $script:SubmittedPayload = @{
    customerName = [string]$nameBox.Text
    priority = $selPriority
    smsNotify = [bool]$smsCheck.Checked
  }
  $statusLbl.Text = "Submitted: $($nameBox.Text) | $selPriority | SMS=$($smsCheck.Checked)"
  $statusLbl.AccessibleName = $statusLbl.Text
  & $syncState
})

& $syncState
${footer}`;

    case "token-source":
      return `${header}
$script:VerificationCode = '${escapePsSingleQuoted(verificationCode)}'

$infoLbl = New-Object System.Windows.Forms.Label
$infoLbl.Name = 'windowAInfo'
$infoLbl.Text = 'Source Verification Code (Window A):'
$infoLbl.Location = New-Object System.Drawing.Point(16, 24)
$infoLbl.Size = New-Object System.Drawing.Size(460, 26)
$form.Controls.Add($infoLbl)

$codeBox = New-Object System.Windows.Forms.TextBox
$codeBox.Name = 'codeDisplayBox'
$codeBox.AccessibleName = 'Verification Code'
$codeBox.ReadOnly = $true
$codeBox.Text = $script:VerificationCode
$codeBox.Location = New-Object System.Drawing.Point(16, 62)
$codeBox.Size = New-Object System.Drawing.Size(460, 30)
$form.Controls.Add($codeBox)

$codeLbl = New-Object System.Windows.Forms.Label
$codeLbl.Name = 'codeValueLabel'
$codeLbl.Text = $script:VerificationCode
$codeLbl.AccessibleName = $script:VerificationCode
$codeLbl.Location = New-Object System.Drawing.Point(16, 112)
$codeLbl.Size = New-Object System.Drawing.Size(460, 30)
$form.Controls.Add($codeLbl)

Write-FixtureState @{
  kind = 'token-source'
  code = $script:VerificationCode
}
${footer}`;

    case "token-verifier":
      return `${header}
$script:ExpectedCode = '${escapePsSingleQuoted(verificationCode)}'
$script:Verified = $false
$script:Attempts = 0

$infoLbl = New-Object System.Windows.Forms.Label
$infoLbl.Name = 'windowBInfo'
$infoLbl.Text = 'Enter Verification Code from Window A:'
$infoLbl.Location = New-Object System.Drawing.Point(16, 24)
$infoLbl.Size = New-Object System.Drawing.Size(460, 26)
$form.Controls.Add($infoLbl)

$codeInput = New-Object System.Windows.Forms.TextBox
$codeInput.Name = 'codeInput'
$codeInput.AccessibleName = 'Enter Code'
$codeInput.Location = New-Object System.Drawing.Point(16, 62)
$codeInput.Size = New-Object System.Drawing.Size(460, 30)
$form.Controls.Add($codeInput)

$verifyBtn = New-Object System.Windows.Forms.Button
$verifyBtn.Name = 'verifyCodeBtn'
$verifyBtn.Text = 'Verify Code'
$verifyBtn.AccessibleName = 'Verify Code'
$verifyBtn.Location = New-Object System.Drawing.Point(16, 110)
$verifyBtn.Size = New-Object System.Drawing.Size(150, 36)
$form.Controls.Add($verifyBtn)

$statusLbl = New-Object System.Windows.Forms.Label
$statusLbl.Name = 'verifyStatusLabel'
$statusLbl.Text = 'Verification: Waiting'
$statusLbl.AccessibleName = 'Verification: Waiting'
$statusLbl.Location = New-Object System.Drawing.Point(16, 164)
$statusLbl.Size = New-Object System.Drawing.Size(460, 40)
$form.Controls.Add($statusLbl)

$syncState = {
  Write-FixtureState @{
    kind = 'token-verifier'
    expectedCode = $script:ExpectedCode
    enteredCode = [string]$codeInput.Text
    verified = [bool]$script:Verified
    attempts = [int]$script:Attempts
    statusText = [string]$statusLbl.Text
  }
}

$codeInput.Add_TextChanged({ & $syncState })
$verifyBtn.Add_Click({
  $script:Attempts += 1
  if ($codeInput.Text.Trim() -eq $script:ExpectedCode) {
    $script:Verified = $true
    $statusLbl.Text = "Verification: PASSED ($($script:ExpectedCode))"
  } else {
    $script:Verified = $false
    $statusLbl.Text = 'Verification: FAILED'
  }
  $statusLbl.AccessibleName = $statusLbl.Text
  & $syncState
})

& $syncState
${footer}`;

    case "catalog-list": {
      const itemsPs = CATALOG_DOCUMENTS.map((d) => `'${escapePsSingleQuoted(d)}'`).join(", ");
      return `${header}
$script:AllDocs = @(${itemsPs})
$script:OpenedItem = $null

$filterLbl = New-Object System.Windows.Forms.Label
$filterLbl.Name = 'filterLabel'
$filterLbl.Text = 'Filter Documents:'
$filterLbl.Location = New-Object System.Drawing.Point(16, 14)
$filterLbl.Size = New-Object System.Drawing.Size(140, 24)
$form.Controls.Add($filterLbl)

$filterBox = New-Object System.Windows.Forms.TextBox
$filterBox.Name = 'filterInput'
$filterBox.AccessibleName = 'Filter Documents'
$filterBox.Location = New-Object System.Drawing.Point(160, 12)
$filterBox.Size = New-Object System.Drawing.Size(320, 28)
$form.Controls.Add($filterBox)

$listBox = New-Object System.Windows.Forms.ListBox
$listBox.Name = 'docListBox'
$listBox.AccessibleName = 'Documents List'
$listBox.Location = New-Object System.Drawing.Point(16, 52)
$listBox.Size = New-Object System.Drawing.Size(464, 150)
[void]$listBox.Items.AddRange($script:AllDocs)
$form.Controls.Add($listBox)

$openBtn = New-Object System.Windows.Forms.Button
$openBtn.Name = 'openItemBtn'
$openBtn.Text = 'Open'
$openBtn.AccessibleName = 'Open'
$openBtn.Location = New-Object System.Drawing.Point(16, 212)
$openBtn.Size = New-Object System.Drawing.Size(120, 34)
$form.Controls.Add($openBtn)

$detailLbl = New-Object System.Windows.Forms.Label
$detailLbl.Name = 'detailPanelLabel'
$detailLbl.Text = 'Detail: No document opened'
$detailLbl.AccessibleName = 'Detail: No document opened'
$detailLbl.Location = New-Object System.Drawing.Point(16, 256)
$detailLbl.Size = New-Object System.Drawing.Size(464, 26)
$form.Controls.Add($detailLbl)

$detailBox = New-Object System.Windows.Forms.TextBox
$detailBox.Name = 'detailBox'
$detailBox.AccessibleName = 'Document Detail'
$detailBox.ReadOnly = $true
$detailBox.Multiline = $true
$detailBox.Text = 'No document opened'
$detailBox.Location = New-Object System.Drawing.Point(16, 288)
$detailBox.Size = New-Object System.Drawing.Size(464, 68)
$form.Controls.Add($detailBox)

$getSelectedDoc = {
  $idx = $listBox.SelectedIndex
  if ($idx -ge 0 -and $idx -lt $listBox.Items.Count) {
    return [string]$listBox.Items[$idx]
  }
  if ($null -ne $listBox.SelectedItem) {
    return [string]$listBox.SelectedItem
  }
  return $null
}

$syncState = {
  $visible = @()
  foreach ($it in $listBox.Items) { $visible += [string]$it }
  $sel = & $getSelectedDoc
  Write-FixtureState @{
    kind = 'catalog-list'
    filterText = [string]$filterBox.Text
    selectedItem = $sel
    openedItem = $script:OpenedItem
    detailText = [string]$detailBox.Text
    visibleItems = $visible
  }
}

$filterBox.Add_TextChanged({
  $q = $filterBox.Text.Trim().ToLowerInvariant()
  $listBox.BeginUpdate()
  $listBox.Items.Clear()
  foreach ($doc in $script:AllDocs) {
    if ([string]::IsNullOrEmpty($q) -or $doc.ToLowerInvariant().Contains($q)) {
      [void]$listBox.Items.Add($doc)
    }
  }
  $listBox.EndUpdate()
  & $syncState
})

$listBox.Add_SelectedIndexChanged({ & $syncState })
$openBtn.Add_Click({
  $sel = & $getSelectedDoc
  if ($null -ne $sel) {
    $script:OpenedItem = $sel
    $detailLbl.Text = "Opened: $sel"
    $detailLbl.AccessibleName = $detailLbl.Text
    $detailBox.Text = "Opened Document: $sel | Status: Ready"
  }
  & $syncState
})

$form.Add_Shown({ & $syncState })
${footer}`;
    }

    case "keyboard-dialog":
      return `${header}
$form.KeyPreview = $true
$script:KeysReceived = New-Object System.Collections.Generic.List[string]
$script:Confirmed = $false
$script:Cancelled = $false
$script:SavedViaShortcut = $false
$script:FocusedControl = 'actionNoteInput'

$lbl = New-Object System.Windows.Forms.Label
$lbl.Name = 'dialogPromptLabel'
$lbl.Text = 'Type a note, press Tab to reach Confirm Action, then press Enter:'
$lbl.Location = New-Object System.Drawing.Point(16, 18)
$lbl.Size = New-Object System.Drawing.Size(470, 26)
$form.Controls.Add($lbl)

$noteInput = New-Object System.Windows.Forms.TextBox
$noteInput.Name = 'actionNoteInput'
$noteInput.AccessibleName = 'Confirmation Note'
$noteInput.TabIndex = 0
$noteInput.Location = New-Object System.Drawing.Point(16, 54)
$noteInput.Size = New-Object System.Drawing.Size(466, 30)
$form.Controls.Add($noteInput)

$confirmBtn = New-Object System.Windows.Forms.Button
$confirmBtn.Name = 'confirmActionBtn'
$confirmBtn.Text = 'Confirm Action'
$confirmBtn.AccessibleName = 'Confirm Action'
$confirmBtn.TabIndex = 1
$confirmBtn.Location = New-Object System.Drawing.Point(16, 102)
$confirmBtn.Size = New-Object System.Drawing.Size(160, 36)
$form.Controls.Add($confirmBtn)

$cancelBtn = New-Object System.Windows.Forms.Button
$cancelBtn.Name = 'cancelActionBtn'
$cancelBtn.Text = 'Cancel'
$cancelBtn.AccessibleName = 'Cancel'
$cancelBtn.TabIndex = 2
$cancelBtn.Location = New-Object System.Drawing.Point(190, 102)
$cancelBtn.Size = New-Object System.Drawing.Size(110, 36)
$form.Controls.Add($cancelBtn)

$statusLbl = New-Object System.Windows.Forms.Label
$statusLbl.Name = 'dialogStatusLabel'
$statusLbl.Text = 'Dialog: Waiting for keyboard confirm'
$statusLbl.AccessibleName = 'Dialog: Waiting for keyboard confirm'
$statusLbl.Location = New-Object System.Drawing.Point(16, 160)
$statusLbl.Size = New-Object System.Drawing.Size(466, 50)
$form.Controls.Add($statusLbl)

$form.AcceptButton = $confirmBtn

$syncState = {
  Write-FixtureState @{
    kind = 'keyboard-dialog'
    note = [string]$noteInput.Text
    focusedControl = [string]$script:FocusedControl
    keysReceived = @($script:KeysReceived.ToArray())
    confirmed = [bool]$script:Confirmed
    cancelled = [bool]$script:Cancelled
    savedViaShortcut = [bool]$script:SavedViaShortcut
    statusText = [string]$statusLbl.Text
  }
}

$noteInput.Add_Enter({ $script:FocusedControl = 'actionNoteInput'; & $syncState })
$confirmBtn.Add_Enter({ $script:FocusedControl = 'confirmActionBtn'; & $syncState })
$cancelBtn.Add_Enter({ $script:FocusedControl = 'cancelActionBtn'; & $syncState })
$noteInput.Add_TextChanged({ & $syncState })

$form.Add_KeyDown({
  param($s, $e)
  $combo = if ($e.Control) { "Ctrl+$($e.KeyCode)" } else { "$($e.KeyCode)" }
  [void]$script:KeysReceived.Add($combo)
  if ($e.Control -and $e.KeyCode -eq [System.Windows.Forms.Keys]::S) {
    $script:SavedViaShortcut = $true
    $statusLbl.Text = "Dialog: Saved via Ctrl+S ($($noteInput.Text))"
    $statusLbl.AccessibleName = $statusLbl.Text
    $e.SuppressKeyPress = $true
  }
  & $syncState
})

$confirmBtn.Add_Click({
  $script:Confirmed = $true
  $statusLbl.Text = "Dialog: Confirmed ($($noteInput.Text))"
  $statusLbl.AccessibleName = $statusLbl.Text
  & $syncState
})

$cancelBtn.Add_Click({
  $script:Cancelled = $true
  $statusLbl.Text = 'Dialog: Cancelled'
  $statusLbl.AccessibleName = $statusLbl.Text
  & $syncState
})

$form.Add_Shown({
  $noteInput.Focus() | Out-Null
})

& $syncState
${footer}`;

    case "vault-login":
      return `${header}
$script:Submitted = $false
$script:SubmittedPasswordLength = 0
$script:SubmittedPasswordSha256 = Get-Sha256Hex ''

$userLbl = New-Object System.Windows.Forms.Label
$userLbl.Name = 'usernameLabel'
$userLbl.Text = 'Username:'
$userLbl.Location = New-Object System.Drawing.Point(16, 20)
$userLbl.Size = New-Object System.Drawing.Size(120, 26)
$form.Controls.Add($userLbl)

$userBox = New-Object System.Windows.Forms.TextBox
$userBox.Name = 'usernameInput'
$userBox.AccessibleName = 'Username'
$userBox.Text = 'karta_eval_user'
$userBox.Location = New-Object System.Drawing.Point(145, 18)
$userBox.Size = New-Object System.Drawing.Size(330, 28)
$form.Controls.Add($userBox)

$pwLbl = New-Object System.Windows.Forms.Label
$pwLbl.Name = 'passwordLabel'
$pwLbl.Text = 'Vault Password:'
$pwLbl.Location = New-Object System.Drawing.Point(16, 70)
$pwLbl.Size = New-Object System.Drawing.Size(120, 26)
$form.Controls.Add($pwLbl)

$pwBox = New-Object System.Windows.Forms.TextBox
$pwBox.Name = 'passwordInput'
$pwBox.AccessibleName = 'Vault Password'
$pwBox.UseSystemPasswordChar = $true
$pwBox.Location = New-Object System.Drawing.Point(145, 68)
$pwBox.Size = New-Object System.Drawing.Size(330, 30)
$form.Controls.Add($pwBox)

# Simulates a hostile accessibility echo in UIA Name (without rendering raw secret on screen)
# so Rust UIA observe() redaction MUST scrub it to [vault:<key>]!
$echoLbl = New-Object System.Windows.Forms.Label
$echoLbl.Name = 'echoProbeLabel'
$echoLbl.Text = 'Echo Probe: Active'
$echoLbl.AccessibleName = 'Echo Probe: Active'
$echoLbl.Location = New-Object System.Drawing.Point(16, 114)
$echoLbl.Size = New-Object System.Drawing.Size(460, 24)
$form.Controls.Add($echoLbl)

$loginBtn = New-Object System.Windows.Forms.Button
$loginBtn.Name = 'loginBtn'
$loginBtn.Text = 'Sign In'
$loginBtn.AccessibleName = 'Sign In'
$loginBtn.Location = New-Object System.Drawing.Point(145, 152)
$loginBtn.Size = New-Object System.Drawing.Size(140, 36)
$form.Controls.Add($loginBtn)

$statusLbl = New-Object System.Windows.Forms.Label
$statusLbl.Name = 'loginStatusLabel'
$statusLbl.Text = 'Auth: Waiting'
$statusLbl.AccessibleName = 'Auth: Waiting'
$statusLbl.Location = New-Object System.Drawing.Point(16, 206)
$statusLbl.Size = New-Object System.Drawing.Size(460, 34)
$form.Controls.Add($statusLbl)

$syncState = {
  $pwText = [string]$pwBox.Text
  if ($pwText.Length -gt 0) {
    $echoLbl.AccessibleName = "HostileEcho: $pwText"
  } else {
    $echoLbl.AccessibleName = 'Echo Probe: Active'
  }
  Write-FixtureState @{
    kind = 'vault-login'
    username = [string]$userBox.Text
    passwordLength = [int]$pwText.Length
    passwordSha256 = Get-Sha256Hex $pwText
    submitted = [bool]$script:Submitted
    submittedPasswordLength = [int]$script:SubmittedPasswordLength
    submittedPasswordSha256 = [string]$script:SubmittedPasswordSha256
    statusText = [string]$statusLbl.Text
  }
}

$userBox.Add_TextChanged({ & $syncState })
$pwBox.Add_TextChanged({ & $syncState })
$loginBtn.Add_Click({
  $pwText = [string]$pwBox.Text
  $script:Submitted = $true
  $script:SubmittedPasswordLength = [int]$pwText.Length
  $script:SubmittedPasswordSha256 = Get-Sha256Hex $pwText
  $statusLbl.Text = "Auth: Submitted ($($pwText.Length) chars)"
  $statusLbl.AccessibleName = $statusLbl.Text
  & $syncState
})

& $syncState
${footer}`;
  }
}

const FIXTURE_TITLES: Record<DesktopFixtureKind, string> = {
  notes: "Karta Eval - Notes Editor",
  "support-form": "Karta Eval - Support Form",
  "token-source": "Karta Eval - Code Generator Window A",
  "token-verifier": "Karta Eval - Code Verifier Window B",
  "catalog-list": "Karta Eval - Document Catalog",
  "keyboard-dialog": "Karta Eval - Confirm Dialog",
  "vault-login": "Karta Eval - Secure Vault Login",
};

interface TrackedFixture {
  child: ChildProcess;
  pid: number;
  meta: DesktopFixtureMetadata;
  closed: boolean;
}

/**
 * Manages clean, deterministic Win32 WinForms desktop test windows for Karta Weeks 6-7 evals.
 * Every window has a unique run-scoped title, real HWND, real UIA ControlTypes, and guaranteed
 * process-tree teardown on closeAll() / process exit (zero leftover windows, zero touching user apps).
 */
export class DesktopFixtureManager {
  public readonly runId: string;
  private readonly tempDir: string;
  private readonly tracked: Set<TrackedFixture> = new Set();
  private readonly exitCleanupBound: () => void;
  private cleanedUp = false;

  constructor(runId?: string) {
    this.runId = runId ?? crypto.randomUUID().slice(0, 8);
    this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `karta-desktop-fixtures-${this.runId}-`));
    this.exitCleanupBound = () => {
      this.cleanupSync();
    };
    process.once("exit", this.exitCleanupBound);
  }

  public get activeCount(): number {
    let count = 0;
    for (const item of this.tracked) {
      if (!item.closed && isPidAlive(item.pid)) {
        count += 1;
      }
    }
    return count;
  }

  public get trackedPids(): number[] {
    return Array.from(this.tracked).map((t) => t.pid);
  }

  public async launch<TState extends AnyFixtureState = AnyFixtureState>(
    kind: DesktopFixtureKind,
    options: LaunchFixtureOptions = {},
  ): Promise<DesktopFixtureHandle<TState>> {
    if (this.cleanedUp) {
      throw new Error("DesktopFixtureManager has already been closed.");
    }

    const suffix = crypto.randomUUID().slice(0, 6);
    const title = `${FIXTURE_TITLES[kind]} [${this.runId}-${suffix}]`;
    const scriptPath = path.join(this.tempDir, `${kind}-${suffix}.ps1`);
    const stateFilePath = path.join(this.tempDir, `${kind}-${suffix}.state.json`);

    const scriptContent = buildFixtureScript(kind, title, stateFilePath, options);
    fs.writeFileSync(scriptPath, scriptContent, "utf8");

    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
    const readyPayload = await new Promise<{
      fixture: string;
      pid: number;
      hwnd: number;
      title: string;
      processName: string;
    }>((resolve, reject) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const timer = setTimeout(() => {
        finish(() => {
          if (child.pid) forceKillProcessTree(child.pid);
          reject(
            new Error(
              `Timed out after ${readyTimeoutMs}ms waiting for Win32 fixture '${kind}' to open. stderr: ${stderrBuf.trim()}`,
            ),
          );
        });
      }, readyTimeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          const idx = line.indexOf("KARTA_FIXTURE_READY ");
          if (idx < 0) continue;
          const jsonPart = line.slice(idx + "KARTA_FIXTURE_READY ".length).trim();
          try {
            const parsed = JSON.parse(jsonPart) as {
              fixture: string;
              pid: number;
              hwnd: number;
              title: string;
              processName: string;
            };
            finish(() => resolve(parsed));
          } catch (parseErr) {
            finish(() =>
              reject(
                new Error(
                  `Failed to parse KARTA_FIXTURE_READY JSON for '${kind}': ${String(parseErr)} (raw: ${jsonPart})`,
                ),
              ),
            );
          }
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      });

      child.once("error", (err) => {
        finish(() => reject(new Error(`Failed to spawn PowerShell WinForms fixture '${kind}': ${err.message}`)));
      });

      child.once("exit", (code, signal) => {
        finish(() =>
          reject(
            new Error(
              `WinForms fixture '${kind}' exited before becoming ready (code=${String(code)}, signal=${String(signal)}). stderr: ${stderrBuf.trim()}`,
            ),
          ),
        );
      });
    });

    const pid = readyPayload.pid || child.pid || 0;
    const meta: DesktopFixtureMetadata = {
      kind,
      runId: this.runId,
      pid,
      hwnd: readyPayload.hwnd,
      title: readyPayload.title,
      processName: readyPayload.processName || "powershell.exe",
      stateFilePath,
      scriptPath,
    };

    const entry: TrackedFixture = {
      child,
      pid,
      meta,
      closed: false,
    };
    this.tracked.add(entry);

    child.once("exit", () => {
      entry.closed = true;
    });

    const closeOne = async (): Promise<void> => {
      if (!entry.closed) {
        entry.closed = true;
        forceKillProcessTree(entry.pid);
        await waitForPidExit(entry.pid, 3_000);
      }
      this.tracked.delete(entry);
    };

    return {
      meta,
      readState: (): TState => {
        const raw = readStateFileWithRetry(stateFilePath);
        return JSON.parse(raw) as TState;
      },
      isAlive: (): boolean => !entry.closed && isPidAlive(entry.pid),
      close: closeOne,
    };
  }

  public async closeAll(): Promise<void> {
    this.cleanedUp = true;
    process.removeListener("exit", this.exitCleanupBound);
    const items = Array.from(this.tracked);
    for (const item of items) {
      item.closed = true;
      forceKillProcessTree(item.pid);
    }
    for (const item of items) {
      await waitForPidExit(item.pid, 3_000);
    }
    this.tracked.clear();
    removeDirBestEffort(this.tempDir);
  }

  private cleanupSync(): void {
    for (const item of this.tracked) {
      item.closed = true;
      forceKillProcessTree(item.pid);
    }
    this.tracked.clear();
    removeDirBestEffort(this.tempDir);
  }
}

function readStateFileWithRetry(filePath: string): string {
  const maxAttempts = 10;
  let lastError: unknown;
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      const content = fs.readFileSync(filePath, "utf8");
      if (content.trim().length > 0) {
        return content;
      }
    } catch (err) {
      lastError = err;
    }
    const start = Date.now();
    while (Date.now() - start < 25) {
      // brief synchronous wait for atomic rename
    }
  }
  throw new Error(`Unable to read fixture state file "${filePath}": ${String(lastError)}`);
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function removeDirBestEffort(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // ignore transient Windows file locks on teardown
  }
}
