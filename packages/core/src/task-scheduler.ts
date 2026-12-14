import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  TaskSchedulerStatusSchema,
  type TaskSchedulerState,
  type TaskSchedulerStatus,
} from "@anvikta-labs/karta-shared";

const execFileAsync = promisify(execFile);

export const DEFAULT_TASK_NAME = "KartaCore" as const;
export const TASK_SCHEDULER_XML_NAMESPACE =
  "http://schemas.microsoft.com/windows/2004/02/mit/task" as const;
export const DEFAULT_SCHTASKS_TIMEOUT_MS = 10_000;

/**
 * Session-0 / non-interactive Task Scheduler tokens strictly forbidden by
 * Architecture v6.1 §1.1 & §10 (UIA, SendInput, capture, and WASAPI mic fail
 * inside Session 0).
 */
export const FORBIDDEN_SESSION0_TOKENS = Object.freeze([
  "S4U",
  "Password",
  "ServiceAccount",
  "InteractiveTokenOrPassword",
  "BootTrigger",
] as const);

const FORBIDDEN_SYSTEM_ACCOUNTS = [
  /^nt\s+authority\\system$/i,
  /^system$/i,
  /^localsystem$/i,
  /^local\s+system$/i,
  /^nt\s+authority\\local\s*service$/i,
  /^localservice$/i,
  /^nt\s+authority\\network\s*service$/i,
  /^networkservice$/i,
  /^s-1-5-18$/i,
  /^s-1-5-19$/i,
  /^s-1-5-20$/i,
];

const SAFE_TASK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.\- ]{0,63}(?:\\[A-Za-z0-9][A-Za-z0-9_.\- ]{0,63})*$/;

export interface BuildLogonTaskXmlOptions {
  /** Windows Scheduled Task name (defaults to `KartaCore`). */
  taskName?: string;
  /** Interactive Windows user account (`DOMAIN\User` or `User`). Defaults to current user. */
  userId?: string;
  /** Full path to portable `node.exe`. */
  nodeExePath: string;
  /** Full path to bundled `core.mjs`. */
  coreMjsPath: string;
  /** Working directory for the daemon process (defaults to directory containing `core.mjs`). */
  workingDirectory?: string;
  /** Extra CLI arguments appended after `"<core.mjs>" daemon`. */
  extraArgs?: readonly string[];
  /** Optional ISO-8601 duration delay after logon (e.g. `PT5S`). */
  logonDelay?: string;
  /** Task description shown in Task Scheduler UI. */
  description?: string;
  /** Task author metadata (defaults to `userId`). */
  author?: string;
  /** Restart interval on failure (ISO-8601 duration, default `PT1M`). */
  restartInterval?: string;
  /** Restart retry count on failure (default `3`). */
  restartCount?: number;
}

export interface ParsedLogonTaskXmlSummary {
  taskUri?: string;
  userId?: string;
  triggerUserId?: string;
  logonType?: string;
  runLevel?: string;
  hasLogonTrigger: boolean;
  logonTriggerEnabled: boolean;
  command?: string;
  arguments?: string;
  workingDirectory?: string;
  multipleInstancesPolicy?: string;
  executionTimeLimit?: string;
  disallowStartIfOnBatteries?: string;
  stopIfGoingOnBatteries?: string;
  restartInterval?: string;
  restartCount?: number;
}

export interface LogonTaskXmlValidationResult {
  valid: boolean;
  session0Safe: boolean;
  logonTrigger: boolean;
  interactiveTokenOnly: boolean;
  errors: string[];
  parsed: ParsedLogonTaskXmlSummary;
}

export interface CommandRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type TaskSchedulerCommandRunner = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number },
) => Promise<CommandRunResult>;

export interface RegisterLogonTaskOptions extends Partial<BuildLogonTaskXmlOptions> {
  /** Prebuilt Task Scheduler XML; validated strictly before invoking `schtasks.exe`. */
  xml?: string;
  /** Injectable command runner for deterministic unit tests (never polls real Task Scheduler). */
  runner?: TaskSchedulerCommandRunner;
  /** Override `schtasks.exe` path if needed. */
  schtasksPath?: string;
  /** Execution timeout in ms (default 10000). */
  timeoutMs?: number;
}

export interface RegisterLogonTaskResult {
  registered: boolean;
  taskName: string;
  xml: string;
  validation: LogonTaskXmlValidationResult;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface UnregisterLogonTaskOptions {
  taskName?: string;
  runner?: TaskSchedulerCommandRunner;
  schtasksPath?: string;
  timeoutMs?: number;
}

export interface UnregisterLogonTaskResult {
  taskName: string;
  existed: boolean;
  removed: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface QueryLogonTaskStatusOptions {
  taskName?: string;
  runner?: TaskSchedulerCommandRunner;
  schtasksPath?: string;
  timeoutMs?: number;
}

export interface DetailedTaskSchedulerStatus extends TaskSchedulerStatus {
  userId?: string | null;
  workingDirectory?: string | null;
  xmlValidation?: LogonTaskXmlValidationResult;
  rawXml?: string;
}

export function validateTaskName(taskName: string): string {
  const trimmed = taskName.trim().replace(/^\\+/, "");
  if (!trimmed || trimmed.includes("..") || /[\r\n\0<>:"|?*]/.test(trimmed)) {
    throw new Error(`Invalid Windows Task Scheduler name "${taskName}".`);
  }
  if (!SAFE_TASK_NAME_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid Windows Task Scheduler name "${taskName}". Use alphanumeric characters, '_', '-', '.', or '\\' folder separators.`,
    );
  }
  return trimmed;
}

export function resolveCurrentWindowsUserId(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const domain = (env["USERDOMAIN"] ?? "").trim();
  const username = (env["USERNAME"] ?? "").trim();
  if (domain && username) {
    return `${domain}\\${username}`;
  }
  if (username) {
    return username;
  }
  try {
    const info = os.userInfo();
    if (info.username && info.username.trim()) {
      return info.username.trim();
    }
  } catch {
    // Fallback below.
  }
  throw new Error(
    "Could not determine current interactive Windows user account (USERDOMAIN\\USERNAME).",
  );
}

function assertNoControlChars(label: string, value: string): string {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\r\n]/.test(value)) {
    throw new Error(`${label} must not contain CR/LF or control characters.`);
  }
  return value;
}

function escapeXmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#([0-9]+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function quoteWindowsArg(arg: string): string {
  assertNoControlChars("Task argument", arg);
  if (arg.length === 0) return '""';
  if (!/[\s"&<>|^()]/.test(arg)) {
    return arg;
  }
  // Escape trailing backslashes before closing quote per Win32 CommandLineToArgvW rules.
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

function isForbiddenSystemAccount(userId: string): boolean {
  const normalized = userId.trim();
  return FORBIDDEN_SYSTEM_ACCOUNTS.some((re) => re.test(normalized));
}

function extractAllTagContents(xml: string, tagName: string): string[] {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "gi");
  const matches: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    matches.push((match[1] ?? "").trim());
  }
  return matches;
}

function extractFirstTagContent(xml: string, tagName: string): string | undefined {
  const found = extractAllTagContents(xml, tagName);
  return found[0];
}

/**
 * Encodes Task Scheduler XML as UTF-16LE with BOM (Microsoft's canonical
 * `schtasks.exe /Create /XML` encoding).
 */
export function encodeTaskXmlUtf16Le(xml: string): Buffer {
  const bom = Buffer.from([0xff, 0xfe]);
  const body = Buffer.from(xml, "utf16le");
  return Buffer.concat([bom, body]);
}

/**
 * Strictly validates Windows Task Scheduler v1.2 XML against Architecture v6.1
 * §1.1 & §10 interactive-session security invariants.
 *
 * REJECTS any XML that attempts Session 0 execution (`S4U`, `Password`,
 * `ServiceAccount`, `InteractiveTokenOrPassword`, `BootTrigger`, or system
 * service accounts), even if obfuscated with XML comments or character entities.
 */
export function validateLogonTaskXml(xml: string): LogonTaskXmlValidationResult {
  const errors: string[] = [];

  if (typeof xml !== "string" || xml.trim().length === 0) {
    return {
      valid: false,
      session0Safe: false,
      logonTrigger: false,
      interactiveTokenOnly: false,
      errors: ["Task Scheduler XML is empty."],
      parsed: {
        hasLogonTrigger: false,
        logonTriggerEnabled: false,
      },
    };
  }

  if (xml.includes("\0")) {
    errors.push("Task Scheduler XML contains forbidden NUL bytes.");
  }

  // Strip XML comments so attackers cannot smuggle or split tags via comments.
  const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, "");
  // Decode entities for forbidden-token scanning (prevents `&#83;4U` bypasses).
  const decodedForScan = decodeXmlEntities(withoutComments);

  // Check Task root element and Task Scheduler namespace.
  const taskRootMatch = /<Task\b([^>]*)>/i.exec(withoutComments);
  if (!taskRootMatch) {
    errors.push("Missing <Task> root element.");
  } else {
    const attrs = taskRootMatch[1] ?? "";
    if (!attrs.includes(TASK_SCHEDULER_XML_NAMESPACE)) {
      errors.push(
        `Missing required Task Scheduler namespace "${TASK_SCHEDULER_XML_NAMESPACE}".`,
      );
    }
    if (!/version\s*=\s*["']1\.[234]["']/i.test(attrs)) {
      errors.push('Task element must declare a valid Task Scheduler version (e.g. version="1.2").');
    }
  }

  // HARD SECURITY INVARIANT: Reject Session 0 / non-interactive triggers & logon types.
  let session0Safe = true;
  const markSession0Violation = (reason: string) => {
    session0Safe = false;
    errors.push(reason);
  };

  if (/<\s*BootTrigger\b/i.test(decodedForScan) || /\bBootTrigger\b/i.test(decodedForScan)) {
    markSession0Violation(
      "Forbidden Session-0 trigger detected: BootTrigger is not allowed (§1.1 requires LogonTrigger in interactive user session).",
    );
  }
  if (/\bInteractiveTokenOrPassword\b/i.test(decodedForScan)) {
    markSession0Violation(
      "Forbidden logon type detected: InteractiveTokenOrPassword is not allowed (may run in Session 0).",
    );
  }
  if (/\bServiceAccount\b/i.test(decodedForScan)) {
    markSession0Violation(
      "Forbidden logon type detected: ServiceAccount is not allowed (runs in Session 0).",
    );
  }
  if (/\bS4U\b/i.test(decodedForScan)) {
    markSession0Violation(
      "Forbidden logon type detected: S4U (Service-for-User) is not allowed (runs in Session 0).",
    );
  }

  // Scan Triggers & Principals blocks strictly for any Password token, plus any <Password> or <LogonType>Password</LogonType> anywhere.
  const principalsBlocks = extractAllTagContents(withoutComments, "Principals");
  const triggersBlocks = extractAllTagContents(withoutComments, "Triggers");
  const securityRegionsDecoded = decodeXmlEntities(
    [...principalsBlocks, ...triggersBlocks].join("\n"),
  );

  if (
    /<\s*Password\b/i.test(decodedForScan) ||
    /<\s*LogonType\b[^>]*>[^<]*\bPassword\b/i.test(decodedForScan) ||
    /\bPassword\b/i.test(securityRegionsDecoded)
  ) {
    markSession0Violation(
      "Forbidden logon type/element detected: Password logon is not allowed (runs whether user is logged on or not / Session 0).",
    );
  }

  // Validate Triggers -> LogonTrigger.
  const logonTriggerBlocks = extractAllTagContents(withoutComments, "LogonTrigger");
  const hasLogonTrigger = logonTriggerBlocks.length > 0;
  let logonTriggerEnabled = false;
  let triggerUserId: string | undefined;

  if (!hasLogonTrigger) {
    errors.push("Missing required <LogonTrigger> inside <Triggers>.");
  } else {
    const firstTrigger = logonTriggerBlocks[0] ?? "";
    const enabledVal = extractFirstTagContent(firstTrigger, "Enabled");
    logonTriggerEnabled = enabledVal?.toLowerCase() === "true";
    if (!logonTriggerEnabled) {
      errors.push("<LogonTrigger> must contain <Enabled>true</Enabled>.");
    }
    const rawTriggerUser = extractFirstTagContent(firstTrigger, "UserId");
    triggerUserId = rawTriggerUser ? decodeXmlEntities(rawTriggerUser).trim() : undefined;
    if (!triggerUserId) {
      errors.push("<LogonTrigger> must specify a non-empty <UserId>.");
    } else if (isForbiddenSystemAccount(triggerUserId)) {
      markSession0Violation(
        `Forbidden system account "${triggerUserId}" in <LogonTrigger><UserId>.`,
      );
    }
  }

  // Validate Principals -> single Principal with InteractiveToken + LeastPrivilege + non-system UserId.
  const principalBlocks = extractAllTagContents(withoutComments, "Principal");
  const allLogonTypes = extractAllTagContents(withoutComments, "LogonType").map((v) =>
    decodeXmlEntities(v).trim(),
  );
  const allRunLevels = extractAllTagContents(withoutComments, "RunLevel").map((v) =>
    decodeXmlEntities(v).trim(),
  );
  const allGroupIds = extractAllTagContents(withoutComments, "GroupId");

  if (principalBlocks.length !== 1) {
    errors.push(
      `Expected exactly one <Principal> element, found ${principalBlocks.length}.`,
    );
  }
  if (allGroupIds.length > 0) {
    markSession0Violation(
      "<Principal> must bind to an interactive <UserId>, never a <GroupId>.",
    );
  }

  let interactiveTokenOnly = false;
  const principalLogonType = principalBlocks[0]
    ? extractFirstTagContent(principalBlocks[0], "LogonType")
    : undefined;
  const principalRunLevel = principalBlocks[0]
    ? extractFirstTagContent(principalBlocks[0], "RunLevel")
    : undefined;

  if (allLogonTypes.length !== 1) {
    markSession0Violation(
      `Expected exactly one <LogonType> element ("InteractiveToken"), found ${allLogonTypes.length}.`,
    );
  } else if (
    allLogonTypes[0] !== "InteractiveToken" ||
    decodeXmlEntities(principalLogonType ?? "").trim() !== "InteractiveToken"
  ) {
    markSession0Violation(
      `Invalid <LogonType> "${allLogonTypes[0]}". Must be strictly "InteractiveToken" inside <Principal>.`,
    );
  } else {
    interactiveTokenOnly = true;
  }

  if (
    allRunLevels.length !== 1 ||
    allRunLevels[0] !== "LeastPrivilege" ||
    decodeXmlEntities(principalRunLevel ?? "").trim() !== "LeastPrivilege"
  ) {
    errors.push(
      `Expected a single <RunLevel>LeastPrivilege</RunLevel> inside <Principal> (found: ${allRunLevels.join(", ") || "none"}).`,
    );
  }

  const principalUserRaw = principalBlocks[0]
    ? extractFirstTagContent(principalBlocks[0], "UserId")
    : undefined;
  const userId = principalUserRaw ? decodeXmlEntities(principalUserRaw).trim() : undefined;
  if (!userId) {
    errors.push("<Principal> must specify a non-empty <UserId>.");
  } else if (isForbiddenSystemAccount(userId)) {
    markSession0Violation(
      `Forbidden system account "${userId}" in <Principal><UserId>.`,
    );
  }

  if (userId && triggerUserId && userId.toLowerCase() !== triggerUserId.toLowerCase()) {
    errors.push(
      `<LogonTrigger><UserId> ("${triggerUserId}") must match <Principal><UserId> ("${userId}").`,
    );
  }

  // Validate Settings.
  const settingsBlock = extractFirstTagContent(withoutComments, "Settings") ?? "";
  const multipleInstancesPolicy = extractFirstTagContent(
    settingsBlock,
    "MultipleInstancesPolicy",
  );
  const disallowStartIfOnBatteries = extractFirstTagContent(
    settingsBlock,
    "DisallowStartIfOnBatteries",
  );
  const stopIfGoingOnBatteries = extractFirstTagContent(
    settingsBlock,
    "StopIfGoingOnBatteries",
  );
  const executionTimeLimit = extractFirstTagContent(settingsBlock, "ExecutionTimeLimit");
  const restartBlock = extractFirstTagContent(settingsBlock, "RestartOnFailure");
  const restartInterval = restartBlock
    ? extractFirstTagContent(restartBlock, "Interval")
    : undefined;
  const restartCountRaw = restartBlock
    ? extractFirstTagContent(restartBlock, "Count")
    : undefined;
  const restartCount = restartCountRaw ? Number.parseInt(restartCountRaw, 10) : undefined;

  if (multipleInstancesPolicy !== "IgnoreNew") {
    errors.push(
      `<Settings><MultipleInstancesPolicy> must be "IgnoreNew" (found "${multipleInstancesPolicy ?? "missing"}").`,
    );
  }
  if (disallowStartIfOnBatteries?.toLowerCase() !== "false") {
    errors.push('<Settings><DisallowStartIfOnBatteries> must be "false".');
  }
  if (stopIfGoingOnBatteries?.toLowerCase() !== "false") {
    errors.push('<Settings><StopIfGoingOnBatteries> must be "false".');
  }
  if (executionTimeLimit !== "PT0S") {
    errors.push(
      `<Settings><ExecutionTimeLimit> must be "PT0S" (no auto-termination; found "${executionTimeLimit ?? "missing"}").`,
    );
  }
  if (!restartBlock || !restartInterval || !restartCount || restartCount < 1) {
    errors.push(
      "<Settings><RestartOnFailure> must specify valid <Interval> and positive <Count>.",
    );
  }

  // Validate Actions -> Exec.
  const execBlock = extractFirstTagContent(withoutComments, "Exec") ?? "";
  const commandRaw = extractFirstTagContent(execBlock, "Command");
  const argsRaw = extractFirstTagContent(execBlock, "Arguments");
  const workDirRaw = extractFirstTagContent(execBlock, "WorkingDirectory");

  const command = commandRaw ? decodeXmlEntities(commandRaw).trim() : undefined;
  const args = argsRaw ? decodeXmlEntities(argsRaw).trim() : undefined;
  const workingDirectory = workDirRaw ? decodeXmlEntities(workDirRaw).trim() : undefined;

  if (!command) {
    errors.push("<Actions><Exec> must specify a non-empty <Command>.");
  }
  if (!args) {
    errors.push("<Actions><Exec> must specify non-empty <Arguments>.");
  }

  const taskUriRaw = extractFirstTagContent(withoutComments, "URI");
  const taskUri = taskUriRaw ? decodeXmlEntities(taskUriRaw).trim() : undefined;

  return {
    valid: errors.length === 0 && session0Safe && hasLogonTrigger && interactiveTokenOnly,
    session0Safe,
    logonTrigger: hasLogonTrigger && logonTriggerEnabled,
    interactiveTokenOnly,
    errors,
    parsed: {
      taskUri,
      userId,
      triggerUserId,
      logonType: allLogonTypes[0],
      runLevel: allRunLevels[0],
      hasLogonTrigger,
      logonTriggerEnabled,
      command,
      arguments: args,
      workingDirectory,
      multipleInstancesPolicy,
      executionTimeLimit,
      disallowStartIfOnBatteries,
      stopIfGoingOnBatteries,
      restartInterval,
      restartCount: Number.isFinite(restartCount) ? restartCount : undefined,
    },
  };
}

export function assertValidLogonTaskXml(xml: string): LogonTaskXmlValidationResult {
  const result = validateLogonTaskXml(xml);
  if (!result.valid) {
    throw new Error(
      `Invalid Karta Task Scheduler XML (Session 0 / interactive-logon invariant failed):\n- ${result.errors.join("\n- ")}`,
    );
  }
  return result;
}

/**
 * Generates canonical Windows Task Scheduler v1.2 XML for starting Karta Core
 * at user logon inside the interactive user session (`InteractiveToken` +
 * `LeastPrivilege`, NEVER Session 0).
 */
export function buildLogonTaskXml(options: BuildLogonTaskXmlOptions): string {
  const taskName = validateTaskName(options.taskName ?? DEFAULT_TASK_NAME);
  const userId = assertNoControlChars(
    "userId",
    (options.userId ?? resolveCurrentWindowsUserId()).trim(),
  );
  if (!userId) {
    throw new Error("userId must not be empty.");
  }
  if (isForbiddenSystemAccount(userId)) {
    throw new Error(
      `Refusing to build Task Scheduler XML for system account "${userId}": Karta Core must run in an interactive user session.`,
    );
  }

  const nodeExePath = assertNoControlChars("nodeExePath", path.resolve(options.nodeExePath.trim()));
  const coreMjsPath = assertNoControlChars("coreMjsPath", path.resolve(options.coreMjsPath.trim()));
  const workingDirectory = assertNoControlChars(
    "workingDirectory",
    path.resolve((options.workingDirectory ?? path.dirname(coreMjsPath)).trim()),
  );

  const argParts = [quoteWindowsArg(coreMjsPath), "daemon"];
  if (options.extraArgs) {
    for (const extra of options.extraArgs) {
      if (extra.trim().length > 0) {
        argParts.push(quoteWindowsArg(extra));
      }
    }
  }
  const argumentsLine = argParts.join(" ");

  const author = assertNoControlChars("author", (options.author ?? userId).trim());
  const description = assertNoControlChars(
    "description",
    (
      options.description ??
      "Karta headless Core daemon (interactive user session; runs only when user is logged on)"
    ).trim(),
  );

  const restartInterval = assertNoControlChars(
    "restartInterval",
    (options.restartInterval ?? "PT1M").trim(),
  );
  if (!/^PT\d+[HMS]$/i.test(restartInterval)) {
    throw new Error(`Invalid ISO-8601 restartInterval "${restartInterval}" (expected e.g. "PT1M").`);
  }

  const restartCount = options.restartCount ?? 3;
  if (!Number.isInteger(restartCount) || restartCount < 1 || restartCount > 999) {
    throw new Error(`Invalid restartCount ${restartCount} (expected integer 1..999).`);
  }

  const delayLine =
    options.logonDelay && options.logonDelay.trim()
      ? `\r\n      <Delay>${escapeXmlText(assertNoControlChars("logonDelay", options.logonDelay.trim()))}</Delay>`
      : "";

  const xml = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    `<Task version="1.2" xmlns="${TASK_SCHEDULER_XML_NAMESPACE}">`,
    "  <RegistrationInfo>",
    `    <Author>${escapeXmlText(author)}</Author>`,
    `    <Description>${escapeXmlText(description)}</Description>`,
    `    <URI>\\${escapeXmlText(taskName)}</URI>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <LogonTrigger>",
    "      <Enabled>true</Enabled>",
    `      <UserId>${escapeXmlText(userId)}</UserId>${delayLine}`,
    "    </LogonTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    `      <UserId>${escapeXmlText(userId)}</UserId>`,
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <IdleSettings>",
    "      <StopOnIdleEnd>false</StopOnIdleEnd>",
    "      <RestartOnIdle>false</RestartOnIdle>",
    "    </IdleSettings>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>false</Hidden>",
    "    <RunOnlyIfIdle>false</RunOnlyIfIdle>",
    "    <WakeToRun>false</WakeToRun>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Priority>7</Priority>",
    "    <RestartOnFailure>",
    `      <Interval>${escapeXmlText(restartInterval)}</Interval>`,
    `      <Count>${restartCount}</Count>`,
    "    </RestartOnFailure>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${escapeXmlText(nodeExePath)}</Command>`,
    `      <Arguments>${escapeXmlText(argumentsLine)}</Arguments>`,
    `      <WorkingDirectory>${escapeXmlText(workingDirectory)}</WorkingDirectory>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");

  // Always self-verify generated XML before returning.
  assertValidLogonTaskXml(xml);
  return xml;
}

const defaultCommandRunner: TaskSchedulerCommandRunner = async (
  command,
  args,
  options,
) => {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      timeout: options?.timeoutMs ?? DEFAULT_SCHTASKS_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      encoding: "utf8",
    });
    return { exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err) {
    const e = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const exitCode = typeof e.code === "number" ? e.code : 1;
    return {
      exitCode,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr:
        typeof e.stderr === "string" && e.stderr.length > 0
          ? e.stderr
          : e.message ?? String(err),
    };
  }
};

function isNotFoundOutput(result: CommandRunResult): boolean {
  const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
  return (
    combined.includes("cannot find the file specified") ||
    combined.includes("cannot find the path specified") ||
    combined.includes("does not exist") ||
    combined.includes("cannot find the task")
  );
}

/**
 * Registers the Karta Core Windows Task Scheduler logon task using UTF-16LE XML.
 * Strictly validates the XML against all Session-0 security invariants BEFORE
 * invoking `schtasks.exe`.
 */
export async function registerLogonTask(
  options: RegisterLogonTaskOptions,
): Promise<RegisterLogonTaskResult> {
  const taskName = validateTaskName(options.taskName ?? DEFAULT_TASK_NAME);

  let xml: string;
  if (options.xml !== undefined) {
    xml = options.xml;
  } else {
    if (!options.nodeExePath || !options.coreMjsPath) {
      throw new Error(
        "registerLogonTask requires either prebuilt `xml` or both `nodeExePath` and `coreMjsPath`.",
      );
    }
    xml = buildLogonTaskXml({
      taskName,
      userId: options.userId,
      nodeExePath: options.nodeExePath,
      coreMjsPath: options.coreMjsPath,
      workingDirectory: options.workingDirectory,
      extraArgs: options.extraArgs,
      logonDelay: options.logonDelay,
      description: options.description,
      author: options.author,
      restartInterval: options.restartInterval,
      restartCount: options.restartCount,
    });
  }

  // Enforce hard security gate on ANY XML (generated or caller-supplied).
  const validation = assertValidLogonTaskXml(xml);

  const runner = options.runner ?? defaultCommandRunner;
  const schtasksPath = options.schtasksPath ?? "schtasks.exe";
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-task-xml-"));
  const xmlFilePath = path.join(tempDir, `${taskName.replace(/[\\/\s]/g, "_")}.xml`);

  try {
    fs.writeFileSync(xmlFilePath, encodeTaskXmlUtf16Le(xml));
    const res = await runner(
      schtasksPath,
      ["/Create", "/TN", taskName, "/XML", xmlFilePath, "/F"],
      { timeoutMs: options.timeoutMs },
    );

    if (res.exitCode !== 0) {
      throw new Error(
        `schtasks /Create failed for task "${taskName}" (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }

    return {
      registered: true,
      taskName,
      xml,
      validation,
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp XML file.
    }
  }
}

/**
 * Unregisters the Karta Core Windows Task Scheduler task cleanly.
 * Succeeds with `{ existed: false, removed: false }` if the task does not exist.
 */
export async function unregisterLogonTask(
  options: UnregisterLogonTaskOptions = {},
): Promise<UnregisterLogonTaskResult> {
  const taskName = validateTaskName(options.taskName ?? DEFAULT_TASK_NAME);
  const runner = options.runner ?? defaultCommandRunner;
  const schtasksPath = options.schtasksPath ?? "schtasks.exe";

  const res = await runner(schtasksPath, ["/Delete", "/TN", taskName, "/F"], {
    timeoutMs: options.timeoutMs,
  });

  if (res.exitCode === 0) {
    return {
      taskName,
      existed: true,
      removed: true,
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
    };
  }

  if (isNotFoundOutput(res)) {
    return {
      taskName,
      existed: false,
      removed: false,
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
    };
  }

  throw new Error(
    `schtasks /Delete failed for task "${taskName}" (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
  );
}

function parseSchtasksListOutput(output: string): {
  state: TaskSchedulerState;
  nextRunTime: string | null;
  lastRunTime: string | null;
  lastTaskResult: number | null;
} {
  let state: TaskSchedulerState = "Unknown";
  let nextRunTime: string | null = null;
  let lastRunTime: string | null = null;
  let lastTaskResult: number | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    const idx = rawLine.indexOf(":");
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim().toLowerCase();
    const val = rawLine.slice(idx + 1).trim();
    if (!val) continue;

    if (key === "status") {
      const lowered = val.toLowerCase();
      if (lowered === "ready") state = "Ready";
      else if (lowered === "running") state = "Running";
      else if (lowered === "disabled") state = "Disabled";
      else if (lowered === "queued") state = "Queued";
      else state = "Unknown";
    } else if (key === "next run time") {
      nextRunTime = val === "N/A" ? null : val;
    } else if (key === "last run time") {
      lastRunTime = val === "N/A" ? null : val;
    } else if (key === "last result") {
      const parsedNum = Number.parseInt(val, 10);
      lastTaskResult = Number.isFinite(parsedNum) ? parsedNum : null;
    }
  }

  return { state, nextRunTime, lastRunTime, lastTaskResult };
}

/**
 * Projects a `DetailedTaskSchedulerStatus` down to the strict Zod-validated
 * `TaskSchedulerStatus` contract used by `service.status` JSON-RPC 2.0 responses.
 */
export function toSharedTaskSchedulerStatus(
  status: DetailedTaskSchedulerStatus,
): TaskSchedulerStatus {
  return TaskSchedulerStatusSchema.parse({
    taskName: status.taskName,
    registered: status.registered,
    state: status.state,
    logonTrigger: status.logonTrigger,
    interactiveTokenOnly: status.interactiveTokenOnly,
    session0Safe: status.session0Safe,
    nextRunTime: status.nextRunTime ?? null,
    lastRunTime: status.lastRunTime ?? null,
    lastTaskResult: status.lastTaskResult ?? null,
    command: status.command ?? null,
    error: status.error ?? null,
  });
}

/**
 * Queries Windows Task Scheduler for `taskName` (defaults to `KartaCore`),
 * exporting its XML to verify interactive-session / anti-Session-0 invariants.
 */
export async function queryLogonTaskStatus(
  options: QueryLogonTaskStatusOptions = {},
): Promise<DetailedTaskSchedulerStatus> {
  const taskName = validateTaskName(options.taskName ?? DEFAULT_TASK_NAME);
  const runner = options.runner ?? defaultCommandRunner;
  const schtasksPath = options.schtasksPath ?? "schtasks.exe";

  const xmlRes = await runner(schtasksPath, ["/Query", "/TN", taskName, "/XML"], {
    timeoutMs: options.timeoutMs,
  });

  if (xmlRes.exitCode !== 0) {
    if (isNotFoundOutput(xmlRes)) {
      return {
        taskName,
        registered: false,
        state: "NotRegistered",
        logonTrigger: false,
        interactiveTokenOnly: false,
        session0Safe: true,
        nextRunTime: null,
        lastRunTime: null,
        lastTaskResult: null,
        command: null,
        error: null,
      };
    }

    return {
      taskName,
      registered: false,
      state: "Unknown",
      logonTrigger: false,
      interactiveTokenOnly: false,
      session0Safe: false,
      nextRunTime: null,
      lastRunTime: null,
      lastTaskResult: null,
      command: null,
      error: xmlRes.stderr.trim() || xmlRes.stdout.trim() || `schtasks exited with ${xmlRes.exitCode}`,
    };
  }

  const rawXml = xmlRes.stdout;
  const validation = validateLogonTaskXml(rawXml);

  // Query runtime status fields (Ready/Running/Disabled, next/last run time).
  const listRes = await runner(
    schtasksPath,
    ["/Query", "/TN", taskName, "/FO", "LIST", "/V"],
    { timeoutMs: options.timeoutMs },
  );

  const listInfo =
    listRes.exitCode === 0
      ? parseSchtasksListOutput(listRes.stdout)
      : {
          state: "Ready" as TaskSchedulerState,
          nextRunTime: null,
          lastRunTime: null,
          lastTaskResult: null,
        };

  const commandLine = validation.parsed.command
    ? validation.parsed.arguments
      ? `${validation.parsed.command} ${validation.parsed.arguments}`
      : validation.parsed.command
    : null;

  const base = TaskSchedulerStatusSchema.parse({
    taskName,
    registered: true,
    state: listInfo.state,
    logonTrigger: validation.logonTrigger,
    interactiveTokenOnly: validation.interactiveTokenOnly,
    session0Safe: validation.session0Safe,
    nextRunTime: listInfo.nextRunTime,
    lastRunTime: listInfo.lastRunTime,
    lastTaskResult: listInfo.lastTaskResult,
    command: commandLine,
    error: validation.valid ? null : validation.errors.join("; "),
  });

  return {
    ...base,
    userId: validation.parsed.userId ?? null,
    workingDirectory: validation.parsed.workingDirectory ?? null,
    xmlValidation: validation,
    rawXml,
  };
}
