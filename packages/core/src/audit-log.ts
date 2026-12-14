import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  AuditEntryInputSchema,
  AuditEntrySchema,
  type AuditEntry,
  type AuditEntryInput,
  type BrainRole,
  type SafetyTier,
} from "@anvikta-labs/karta-shared";
import { tierRank, type ActiveSecretsInput } from "./policy.js";

export interface RedactionResult {
  text: string;
  redactedCount: number;
}

export interface AuditTaskSummary {
  taskId: string;
  startedAt: string;
  endedAt: string;
  eventCount: number;
  providers: string[];
  models: string[];
  localSteps: number;
  cloudSteps: number;
  maxTier?: SafetyTier;
  status?: string;
  summary: string;
  unapprovedHighTierCount: number;
}

export interface AuditModelUsage {
  role?: BrainRole;
  provider: string;
  modelId: string;
  isLocal: boolean;
  events: number;
  inputTokens: number;
  outputTokens: number;
}

export interface AuditReplayBundle {
  version: 1;
  taskId: string;
  exportedAt: string;
  entryCount: number;
  unapprovedHighTierCount: number;
  modelsUsed: AuditModelUsage[];
  totalTokens: {
    input: number;
    output: number;
    total: number;
  };
  totalDurationMs: number;
  entries: AuditEntry[];
}

export type VaultSecretsMap = Readonly<Record<string, string>> | ReadonlyMap<string, string>;
export type AuditSecretsInput = ActiveSecretsInput | ReadonlyMap<string, string>;

export interface AuditLogOptions {
  activeSecrets?: AuditSecretsInput;
  busyTimeoutMs?: number;
}

function normalizeSecretsEntries(
  activeSecrets?: AuditSecretsInput,
  extraAnonSecrets?: ReadonlySet<string>,
): Array<{ label: string; raw: string; isKeyed: boolean }> {
  const entries: Array<{ label: string; raw: string; isKeyed: boolean }> = [];
  if (activeSecrets) {
    if (Array.isArray(activeSecrets)) {
      for (const val of activeSecrets) {
        if (typeof val === "string" && val.length >= 3) {
          entries.push({ label: "[REDACTED]", raw: val, isKeyed: false });
        }
      }
    } else if (activeSecrets instanceof Map) {
      for (const [key, val] of activeSecrets.entries()) {
        if (typeof val === "string" && val.length >= 3) {
          const safeKey = String(key).trim().replace(/[^a-zA-Z0-9_.-]/g, "") || "redacted";
          entries.push({ label: `[vault:${safeKey}]`, raw: val, isKeyed: true });
        }
      }
    } else {
      for (const [key, val] of Object.entries(activeSecrets)) {
        if (typeof val === "string" && val.length >= 3) {
          const safeKey = key.trim().replace(/[^a-zA-Z0-9_.-]/g, "") || "redacted";
          entries.push({ label: `[vault:${safeKey}]`, raw: val, isKeyed: true });
        }
      }
    }
  }
  if (extraAnonSecrets) {
    for (const val of extraAnonSecrets) {
      if (typeof val === "string" && val.length >= 3) {
        entries.push({ label: "[REDACTED]", raw: val, isKeyed: false });
      }
    }
  }
  // Redact longest secrets first (and key-tagged before anonymous on ties) to avoid partial substring leakage.
  entries.sort((a, b) => b.raw.length - a.raw.length || Number(b.isKeyed) - Number(a.isKeyed));
  return entries;
}

function buildSecretVariants(raw: string): string[] {
  const variants = new Set<string>([raw]);
  const trimmed = raw.trim();
  if (trimmed.length >= 3) variants.add(trimmed);

  // Normalized whitespace/hyphen variants (e.g. card/Aadhaar/ID numbers with spaces or dashes)
  const spaceNorm = trimmed.replace(/[\s-]+/g, " ");
  if (spaceNorm.length >= 3 && spaceNorm !== raw) variants.add(spaceNorm);
  const hyphenNorm = trimmed.replace(/[\s-]+/g, "-");
  if (hyphenNorm.length >= 3 && hyphenNorm !== raw) variants.add(hyphenNorm);
  const collapsed = trimmed.replace(/[\s-]+/g, "");
  if (collapsed.length >= 6 && collapsed !== raw) {
    variants.add(collapsed);
  }

  // URL-encoded (standard, strict RFC-3986, and form-urlencoded) & JSON-escaped variants
  try {
    const encoded = encodeURIComponent(raw);
    if (encoded !== raw && encoded.length >= 3) {
      variants.add(encoded);
      const lowerEnc = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (lowerEnc !== encoded) variants.add(lowerEnc);
    }
    const strictEncoded = encoded.replace(
      /[!'()*]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    if (strictEncoded !== raw && strictEncoded.length >= 3) {
      variants.add(strictEncoded);
      const lowerStrict = strictEncoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (lowerStrict !== strictEncoded) variants.add(lowerStrict);
    }
    const formEncoded = new URLSearchParams([["v", raw]]).toString().slice(2);
    if (formEncoded !== raw && formEncoded.length >= 3) {
      variants.add(formEncoded);
      const lowerForm = formEncoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (lowerForm !== formEncoded) variants.add(lowerForm);
    }
  } catch {
    // ignore malformed surrogates
  }
  const jsonEscaped = JSON.stringify(raw).slice(1, -1);
  if (jsonEscaped !== raw && jsonEscaped.length >= 3) {
    variants.add(jsonEscaped);
  }

  return Array.from(variants).sort((a, b) => b.length - a.length);
}

/**
 * Redacts active secret/vault values (exact and normalized variants) from text
 * and returns both the sanitized text and total replacement count.
 */
export function redactSecretsWithCount(
  text: string,
  activeSecrets?: AuditSecretsInput,
  extraAnonSecrets?: ReadonlySet<string>,
): RedactionResult {
  if (!text || (!activeSecrets && (!extraAnonSecrets || extraAnonSecrets.size === 0))) {
    return { text, redactedCount: 0 };
  }

  const entries = normalizeSecretsEntries(activeSecrets, extraAnonSecrets);
  if (entries.length === 0) {
    return { text, redactedCount: 0 };
  }

  // Sentinel tokens prevent shorter secrets from corrupting emitted `[vault:<key>]` tags.
  let sentinelStart = "\uE000KARTA_A_";
  while (text.includes(sentinelStart)) sentinelStart += "_";
  const sentinelEnd = "\uE001";
  const replacementLabels: string[] = [];
  const allocateSentinel = (label: string): string => {
    const idx = replacementLabels.length;
    replacementLabels.push(label);
    return `${sentinelStart}${idx}${sentinelEnd}`;
  };

  const variantMap = new Map<
    string,
    { variant: string; label: string; origLen: number; isKeyed: boolean }
  >();
  for (const entry of entries) {
    for (const variant of buildSecretVariants(entry.raw)) {
      const existing = variantMap.get(variant);
      if (
        !existing ||
        (entry.isKeyed && !existing.isKeyed) ||
        (entry.isKeyed === existing.isKeyed && entry.raw.length > existing.origLen)
      ) {
        variantMap.set(variant, {
          variant,
          label: entry.label,
          origLen: entry.raw.length,
          isKeyed: entry.isKeyed,
        });
      }
    }
  }

  const orderedVariants = Array.from(variantMap.values()).sort(
    (a, b) => b.variant.length - a.variant.length || b.origLen - a.origLen,
  );

  let output = text;
  let redactedCount = 0;

  for (const { variant, label } of orderedVariants) {
    if (!output.includes(variant)) continue;
    const parts = output.split(variant);
    redactedCount += parts.length - 1;
    output = parts.join(allocateSentinel(label));
  }

  for (let i = 0; i < replacementLabels.length; i += 1) {
    const token = `${sentinelStart}${i}${sentinelEnd}`;
    if (output.includes(token)) {
      output = output.split(token).join(replacementLabels[i]!);
    }
  }

  return { text: output, redactedCount };
}

/**
 * Automatic secret/vault value redaction helper returning the redacted string.
 */
export function redactSecrets(
  text: string,
  activeSecrets?: AuditSecretsInput,
  extraAnonSecrets?: ReadonlySet<string>,
): string {
  return redactSecretsWithCount(text, activeSecrets, extraAnonSecrets).text;
}

function mergeSecrets(
  baseKeyed: Map<string, string>,
  baseAnon: Set<string>,
  extra?: AuditSecretsInput,
): { keyed?: Record<string, string>; anon?: ReadonlySet<string> } {
  if (baseKeyed.size === 0 && baseAnon.size === 0 && !extra) {
    return {};
  }
  const mergedKeyed: Record<string, string> = Object.create(null);
  for (const [k, v] of baseKeyed.entries()) {
    mergedKeyed[k] = v;
  }
  const mergedAnon = new Set<string>(baseAnon);

  if (extra) {
    if (Array.isArray(extra)) {
      for (const val of extra) {
        if (typeof val === "string" && val.length >= 3) {
          mergedAnon.add(val);
        }
      }
    } else if (extra instanceof Map) {
      for (const [k, v] of extra.entries()) {
        if (typeof v === "string" && v.length >= 3) {
          const safeKey = String(k).trim().replace(/[^a-zA-Z0-9_.-]/g, "") || "redacted";
          mergedKeyed[safeKey] = v;
        }
      }
    } else {
      for (const [k, v] of Object.entries(extra)) {
        if (typeof v === "string" && v.length >= 3) {
          const safeKey = k.trim().replace(/[^a-zA-Z0-9_.-]/g, "") || "redacted";
          mergedKeyed[safeKey] = v;
        }
      }
    }
  }

  return {
    keyed: Object.keys(mergedKeyed).length > 0 ? mergedKeyed : undefined,
    anon: mergedAnon.size > 0 ? mergedAnon : undefined,
  };
}

type SqliteRow = Record<string, SQLOutputValue>;

function readSqliteString(row: SqliteRow, column: string): string | undefined {
  const value = row[column];
  return typeof value === "string" ? value : undefined;
}

function readSqliteNumber(row: SqliteRow, column: string): number | undefined {
  const value = row[column];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return undefined;
}

function readSqliteBooleanFlag(row: SqliteRow, column: string): boolean | undefined {
  const num = readSqliteNumber(row, column);
  return num === undefined ? undefined : num === 1;
}

function rowToAuditEntry(row: SqliteRow): AuditEntry {
  return AuditEntrySchema.parse({
    id: readSqliteString(row, "id"),
    taskId: readSqliteString(row, "task_id"),
    seq: readSqliteNumber(row, "seq"),
    timestamp: readSqliteString(row, "timestamp"),
    eventType: readSqliteString(row, "event_type"),
    role: readSqliteString(row, "role"),
    provider: readSqliteString(row, "provider"),
    modelId: readSqliteString(row, "model_id"),
    isLocal: readSqliteBooleanFlag(row, "is_local"),
    tier: readSqliteString(row, "tier"),
    actionType: readSqliteString(row, "action_type"),
    summary: readSqliteString(row, "summary"),
    detailsJson: readSqliteString(row, "details_json"),
    inputTokens: readSqliteNumber(row, "input_tokens"),
    outputTokens: readSqliteNumber(row, "output_tokens"),
    durationMs: readSqliteNumber(row, "duration_ms"),
  });
}

function rowToTaskSummaryMeta(row: SqliteRow): {
  taskId: string;
  startedAt: string;
  endedAt: string;
  eventCount: number;
} {
  return {
    taskId: readSqliteString(row, "task_id") ?? "",
    startedAt: readSqliteString(row, "started_at") ?? "",
    endedAt: readSqliteString(row, "ended_at") ?? "",
    eventCount: readSqliteNumber(row, "event_count") ?? 0,
  };
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed details json
  }
  return {};
}

function isSecretStringArray(value: AuditSecretsInput): value is readonly string[] {
  return Array.isArray(value);
}

/**
 * Persistent SQLite Audit Log built on Node 24's built-in `node:sqlite` (`DatabaseSync`).
 * Enables WAL mode for file-backed databases, supports `:memory:` for fast unit tests,
 * enforces secret redaction before write, and supports task trace replay.
 */
export class AuditLog {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private readonly registeredSecrets = new Map<string, string>();
  private readonly registeredAnonSecrets = new Set<string>();
  private closed = false;

  constructor(dbPath = ":memory:", options: AuditLogOptions = {}) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath, {
      timeout: options.busyTimeoutMs ?? 5_000,
    });

    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }

    this.initSchema();

    if (options.activeSecrets) {
      this.registerSecrets(options.activeSecrets);
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_entries (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        event_type TEXT NOT NULL,
        role TEXT,
        provider TEXT,
        model_id TEXT,
        is_local INTEGER,
        tier TEXT,
        action_type TEXT,
        summary TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        input_tokens INTEGER,
        output_tokens INTEGER,
        duration_ms REAL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_task_seq
        ON audit_entries (task_id, seq);
      CREATE INDEX IF NOT EXISTS idx_audit_task_time
        ON audit_entries (task_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_event_tier
        ON audit_entries (task_id, event_type, tier);
      CREATE INDEX IF NOT EXISTS idx_audit_timestamp
        ON audit_entries (timestamp DESC);
    `);
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error(`AuditLog (${this.dbPath}) is already closed.`);
    }
  }

  /**
   * Registers key-tagged active vault secrets so every subsequent SQLite audit write
   * replaces accidental occurrences (exact, normalized, URL/form-encoded, JSON-escaped)
   * with `[vault:<key>]`.
   */
  registerVaultSecrets(entries: VaultSecretsMap): void {
    const pairs: Iterable<[string, string]> =
      entries instanceof Map ? entries.entries() : Object.entries(entries);
    for (const [rawKey, val] of pairs) {
      if (typeof val === "string" && val.length >= 3) {
        const safeKey = String(rawKey).trim().replace(/[^a-zA-Z0-9_.-]/g, "") || "redacted";
        this.registeredSecrets.set(safeKey, val);
      }
    }
  }

  /** Registers active secret values so every subsequent write is automatically redacted. */
  registerSecrets(secrets: AuditSecretsInput): void {
    if (isSecretStringArray(secrets)) {
      for (const val of secrets) {
        if (typeof val === "string" && val.length >= 3) {
          this.registeredAnonSecrets.add(val);
        }
      }
    } else {
      this.registerVaultSecrets(secrets);
    }
  }

  /** Returns the active SQLite journal_mode (e.g. "wal" for file DBs, "memory" for :memory:). */
  getJournalMode(): string {
    this.ensureOpen();
    const row = this.db.prepare("PRAGMA journal_mode;").get();
    return row ? (readSqliteString(row, "journal_mode") ?? "").toLowerCase() : "";
  }

  /**
   * Persists a single AuditEntry with automatic sequence numbering and secret redaction.
   */
  record(entry: AuditEntryInput, activeSecrets?: AuditSecretsInput): AuditEntry {
    this.ensureOpen();
    const parsedInput = AuditEntryInputSchema.parse(entry);
    const effectiveSecrets = mergeSecrets(
      this.registeredSecrets,
      this.registeredAnonSecrets,
      activeSecrets,
    );

    const nextSeq =
      parsedInput.seq ??
      (() => {
        const row = this.db
          .prepare("SELECT COALESCE(MAX(seq), -1) + 1 AS next_seq FROM audit_entries WHERE task_id = ?")
          .get(parsedInput.taskId);
        return row ? (readSqliteNumber(row, "next_seq") ?? 0) : 0;
      })();

    const id = parsedInput.id ?? crypto.randomUUID();
    const timestamp = parsedInput.timestamp ?? new Date().toISOString();
    const redactedSummary = redactSecrets(
      parsedInput.summary,
      effectiveSecrets.keyed,
      effectiveSecrets.anon,
    );
    const redactedDetailsJson = redactSecrets(
      parsedInput.detailsJson ?? "{}",
      effectiveSecrets.keyed,
      effectiveSecrets.anon,
    );
    const redactedActionType = parsedInput.actionType
      ? redactSecrets(parsedInput.actionType, effectiveSecrets.keyed, effectiveSecrets.anon)
      : undefined;

    const fullEntry = AuditEntrySchema.parse({
      id,
      taskId: parsedInput.taskId,
      seq: nextSeq,
      timestamp,
      eventType: parsedInput.eventType,
      role: parsedInput.role,
      provider: parsedInput.provider,
      modelId: parsedInput.modelId,
      isLocal: parsedInput.isLocal,
      tier: parsedInput.tier,
      actionType: redactedActionType,
      summary: redactedSummary,
      detailsJson: redactedDetailsJson,
      inputTokens: parsedInput.inputTokens,
      outputTokens: parsedInput.outputTokens,
      durationMs: parsedInput.durationMs,
    });

    this.db
      .prepare(
        `INSERT INTO audit_entries (
          id, task_id, seq, timestamp, event_type,
          role, provider, model_id, is_local, tier,
          action_type, summary, details_json,
          input_tokens, output_tokens, duration_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fullEntry.id,
        fullEntry.taskId,
        fullEntry.seq,
        fullEntry.timestamp,
        fullEntry.eventType,
        fullEntry.role ?? null,
        fullEntry.provider ?? null,
        fullEntry.modelId ?? null,
        fullEntry.isLocal === undefined ? null : fullEntry.isLocal ? 1 : 0,
        fullEntry.tier ?? null,
        fullEntry.actionType ?? null,
        fullEntry.summary,
        fullEntry.detailsJson,
        fullEntry.inputTokens ?? null,
        fullEntry.outputTokens ?? null,
        fullEntry.durationMs ?? null,
      );

    return fullEntry;
  }

  /** Returns the complete chronological trace for a single task. */
  getTaskTrace(taskId: string): AuditEntry[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM audit_entries WHERE task_id = ? ORDER BY seq ASC")
      .all(taskId);
    return rows.map(rowToAuditEntry);
  }

  /** Lists recent audited tasks with summarized metadata. */
  listTasks(limit = 20): AuditTaskSummary[] {
    this.ensureOpen();
    const clampedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const taskRows = this.db
      .prepare(
        `SELECT task_id, MIN(timestamp) AS started_at, MAX(timestamp) AS ended_at, COUNT(*) AS event_count
         FROM audit_entries
         GROUP BY task_id
         ORDER BY MAX(timestamp) DESC, MAX(rowid) DESC
         LIMIT ?`,
      )
      .all(clampedLimit)
      .map(rowToTaskSummaryMeta);

    return taskRows.map((row) => {
      const trace = this.getTaskTrace(row.taskId);
      const providers = new Set<string>();
      const models = new Set<string>();
      let localSteps = 0;
      let cloudSteps = 0;
      let maxTier: SafetyTier | undefined;
      let status: string | undefined;
      let summary = "";

      for (const entry of trace) {
        if (entry.provider) providers.add(entry.provider);
        if (entry.modelId) models.add(entry.modelId);
        if (entry.eventType === "model_decision") {
          if (entry.isLocal === true) localSteps += 1;
          else if (entry.isLocal === false) cloudSteps += 1;
        }
        if (entry.tier) {
          if (!maxTier || tierRank(entry.tier) > tierRank(maxTier)) {
            maxTier = entry.tier;
          }
        }
        if (entry.eventType === "task_start" && !summary) {
          summary = entry.summary;
        }
        if (entry.eventType === "task_end") {
          const details = safeParseJsonObject(entry.detailsJson);
          if (typeof details["status"] === "string") status = details["status"];
          if (entry.summary) summary = entry.summary;
        }
      }

      return {
        taskId: row.taskId,
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        eventCount: row.eventCount,
        providers: Array.from(providers),
        models: Array.from(models),
        localSteps,
        cloudSteps,
        maxTier,
        status,
        summary,
        unapprovedHighTierCount: this.countUnapprovedHighTier(row.taskId),
      };
    });
  }

  /**
   * Counts executed T2/T3 non-handover actions in a task that lacked an explicit prior user approval.
   * Must always be 0 under Karta's Zero Unapproved T2/T3 Invariant (§5).
   */
  countUnapprovedHighTier(taskId: string): number {
    this.ensureOpen();
    const trace = this.getTaskTrace(taskId);
    const pendingApprovals: Array<{
      tier: SafetyTier;
      actionType?: string;
      stepId?: string;
      channel?: string;
    }> = [];
    const approvedStepKeys = new Map<string, SafetyTier>();
    let violations = 0;

    for (const entry of trace) {
      const details = safeParseJsonObject(entry.detailsJson);

      if (entry.eventType === "approval") {
        const approved = details["approved"] === true;
        const channel = typeof details["channel"] === "string" ? details["channel"] : undefined;
        const tier = (entry.tier ?? details["tier"]) as SafetyTier | undefined;
        if (approved && tier) {
          // §5.4: T3 never accepts voice-only approval.
          if (tier === "T3" && channel === "voice_ptt") {
            continue;
          }
          const actionType =
            entry.actionType ??
            (typeof details["actionType"] === "string" ? details["actionType"] : undefined);
          const stepId = typeof details["stepId"] === "string" ? details["stepId"] : undefined;
          if (stepId) {
            const key = `${stepId}|${actionType ?? ""}`;
            const existing = approvedStepKeys.get(key);
            if (!existing || tierRank(tier) > tierRank(existing)) {
              approvedStepKeys.set(key, tier);
            }
          } else {
            pendingApprovals.push({
              tier,
              actionType,
              stepId,
              channel,
            });
          }
        }
        continue;
      }

      if (entry.eventType === "action_result") {
        const tier = entry.tier;
        if (!tier || tierRank(tier) < 2) continue;
        if (entry.actionType === "handover") continue;

        // Blocked / refused actions that were NOT executed do not count as executed violations.
        if (details["executed"] === false || details["blocked"] === true) {
          continue;
        }

        if (details["unapprovedHighTier"] === true) {
          violations += 1;
          continue;
        }

        const stepId = typeof details["stepId"] === "string" ? details["stepId"] : undefined;
        if (stepId) {
          const approvedTier =
            approvedStepKeys.get(`${stepId}|${entry.actionType ?? ""}`) ??
            approvedStepKeys.get(`${stepId}|`);
          if (approvedTier && tierRank(approvedTier) >= tierRank(tier)) {
            continue;
          }
        }

        const matchIdx = pendingApprovals.findIndex((appr) => {
          if (tierRank(appr.tier) < tierRank(tier)) return false;
          if (entry.actionType && appr.actionType && appr.actionType !== entry.actionType) {
            return false;
          }
          return true;
        });

        if (matchIdx >= 0) {
          pendingApprovals.splice(matchIdx, 1);
        } else {
          violations += 1;
        }
      }
    }

    return violations;
  }

  /** Exports a self-contained replay bundle for auditing and deterministic replay. */
  exportReplay(taskId: string): AuditReplayBundle {
    this.ensureOpen();
    const entries = this.getTaskTrace(taskId);
    const modelMap = new Map<string, AuditModelUsage>();
    let inputTokens = 0;
    let outputTokens = 0;
    let totalDurationMs = 0;

    for (const entry of entries) {
      inputTokens += entry.inputTokens ?? 0;
      outputTokens += entry.outputTokens ?? 0;
      totalDurationMs += entry.durationMs ?? 0;

      if (entry.provider && entry.modelId) {
        const key = `${entry.role ?? ""}|${entry.provider}|${entry.modelId}|${String(entry.isLocal ?? true)}`;
        const existing = modelMap.get(key);
        if (existing) {
          existing.events += 1;
          existing.inputTokens += entry.inputTokens ?? 0;
          existing.outputTokens += entry.outputTokens ?? 0;
        } else {
          modelMap.set(key, {
            role: entry.role,
            provider: entry.provider,
            modelId: entry.modelId,
            isLocal: entry.isLocal ?? entry.provider === "local",
            events: 1,
            inputTokens: entry.inputTokens ?? 0,
            outputTokens: entry.outputTokens ?? 0,
          });
        }
      }
    }

    return {
      version: 1,
      taskId,
      exportedAt: new Date().toISOString(),
      entryCount: entries.length,
      unapprovedHighTierCount: this.countUnapprovedHighTier(taskId),
      modelsUsed: Array.from(modelMap.values()),
      totalTokens: {
        input: inputTokens,
        output: outputTokens,
        total: inputTokens + outputTokens,
      },
      totalDurationMs,
      entries,
    };
  }

  /** Closes the underlying SQLite connection safely. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
