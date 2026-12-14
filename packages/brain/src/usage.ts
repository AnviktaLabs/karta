import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  BrainRoleSchema,
  getDefaultUsageDir,
  type CostGuardConfig,
} from "@anvikta-labs/karta-shared";

const UsageEntrySchema = z.object({
  role: BrainRoleSchema,
  provider: z.string().min(1),
  modelId: z.string().min(1),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  estimatedInr: z.number().nonnegative(),
  timestamp: z.number().int().nonnegative(),
});

const PersistedDailyUsageSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  entries: z.array(UsageEntrySchema),
});

export type UsageEntry = z.infer<typeof UsageEntrySchema>;

export class CostGuardExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CostGuardExceededError";
  }
}

export function getLocalDateKey(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function getDefaultDailyUsageFilePath(
  now: Date = new Date(),
  usageDir: string = getDefaultUsageDir(),
): string {
  return path.join(usageDir, `usage-${getLocalDateKey(now)}.json`);
}

export interface UsageTrackerOptions {
  /** Pass `null` for in-memory only; omit for `%APPDATA%\Karta\usage\usage-YYYY-MM-DD.json`. */
  storagePath?: string | null;
  now?: () => Date;
}

export class UsageTracker {
  private entries: UsageEntry[] = [];
  private readonly storagePath: string | null;
  private readonly now: () => Date;
  private currentDateKey: string;

  constructor(
    private readonly config: CostGuardConfig,
    options: UsageTrackerOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.currentDateKey = getLocalDateKey(this.now());
    this.storagePath =
      options.storagePath === undefined
        ? getDefaultDailyUsageFilePath(this.now())
        : options.storagePath;
    this.reloadFromDisk();
  }

  private reloadFromDisk(): void {
    const today = getLocalDateKey(this.now());
    if (today !== this.currentDateKey) {
      this.currentDateKey = today;
      this.entries = [];
    }
    if (!this.storagePath || !fs.existsSync(this.storagePath)) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.storagePath, "utf8");
      const parsed = PersistedDailyUsageSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.entries = parsed.data.date === this.currentDateKey ? parsed.data.entries : [];
      }
    } catch {
      // Corrupted usage file: keep current in-memory state.
    }
  }

  private persistToDisk(): void {
    if (!this.storagePath) {
      return;
    }
    const dir = path.dirname(this.storagePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.usage-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`,
    );
    const payload = JSON.stringify(
      {
        date: this.currentDateKey,
        entries: this.entries,
      },
      null,
      2,
    );
    fs.writeFileSync(tmpPath, payload, "utf8");
    fs.renameSync(tmpPath, this.storagePath);
  }

  record(entry: Omit<UsageEntry, "timestamp">): void {
    this.reloadFromDisk();
    this.entries.push({ ...entry, timestamp: this.now().getTime() });
    this.persistToDisk();
  }

  getTotals(): { totalTokens: number; totalInr: number; calls: number; date: string } {
    this.reloadFromDisk();
    let totalTokens = 0;
    let totalInr = 0;
    for (const e of this.entries) {
      totalTokens += e.inputTokens + e.outputTokens;
      totalInr += e.estimatedInr;
    }
    return {
      totalTokens,
      totalInr,
      calls: this.entries.length,
      date: this.currentDateKey,
    };
  }

  assertWithinBudget(isLocal: boolean): void {
    if (isLocal || !this.config.enabled) {
      return;
    }
    const { totalTokens, totalInr } = this.getTotals();
    if (totalTokens >= this.config.daily_token_cap) {
      throw new CostGuardExceededError(
        `Daily token cap reached (${totalTokens}/${this.config.daily_token_cap}). Falling back to local models or raise cost_guard.daily_token_cap.`,
      );
    }
    if (totalInr >= this.config.daily_inr_cap) {
      throw new CostGuardExceededError(
        `Daily INR cap reached (₹${totalInr.toFixed(2)}/₹${this.config.daily_inr_cap}).`,
      );
    }
  }

  listEntries(): readonly UsageEntry[] {
    this.reloadFromDisk();
    return this.entries;
  }

  getStoragePath(): string | null {
    return this.storagePath;
  }
}
