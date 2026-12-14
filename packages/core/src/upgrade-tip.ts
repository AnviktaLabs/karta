import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  UPGRADE_TIP_COPY,
  UpgradeTipReasonSchema,
  UpgradeTipStatusSchema,
  getDefaultConfigPath,
  type UpgradeTipReason,
  type UpgradeTipStatus,
} from "@anvikta-labs/karta-shared";

export { UPGRADE_TIP_COPY };

const PersistedUpgradeTipStateSchema = z.object({
  version: z.literal(1).default(1),
  visible: z.boolean().default(false),
  dismissed: z.boolean().default(false),
  dismissedAt: z.string().nullable().default(null),
  shownCount: z.number().int().nonnegative().default(0),
  firstCompletionTriggered: z.boolean().default(false),
  reason: UpgradeTipReasonSchema.nullable().default(null),
  triggeredAt: z.string().nullable().default(null),
});

type PersistedUpgradeTipState = z.infer<typeof PersistedUpgradeTipStateSchema>;

export interface UpgradeTipManagerOptions {
  /** Directory where `upgrade-tip.json` is stored (always pass a temp dir in tests!). */
  stateDir?: string;
  /** Explicit file path for `upgrade-tip.json` (takes precedence over `stateDir`). */
  stateFilePath?: string;
  /** Optional callback returning whether any cloud API key is configured. */
  hasCloudKeys?: () => boolean;
}

export interface LocalTaskCompletionInput {
  /** True when the completed task ran using only local models (0 cloud calls). */
  localOnly: boolean;
  /** True when the local planner struggled (retries, clarification, high steps, or failure). */
  struggled?: boolean;
  /** Override cloud-key detection for this evaluation. */
  hasCloudKeys?: boolean;
}

export interface LocalTaskCompletionTipResult {
  shouldShow: boolean;
  tip: string | null;
  status: UpgradeTipStatus;
}

function defaultState(): PersistedUpgradeTipState {
  return {
    version: 1,
    visible: false,
    dismissed: false,
    dismissedAt: null,
    shownCount: 0,
    firstCompletionTriggered: false,
    reason: null,
    triggeredAt: null,
  };
}

/**
 * Manages the Architecture v6.1 §2.3 one-time, non-blocking "add frontier model" tip:
 *   "Task complete ✅ using your local model. Adding a frontier model (Gemini, DeepSeek, OpenAI…) gives better results on complex tasks. `karta keys set <provider>`"
 *
 * Rules:
 * - Never blocks task execution or requires a cloud key.
 * - Triggers once on the first local-only task completion (when no cloud keys exist),
 *   or when the local planner struggled on a complex task (if not yet dismissed).
 * - Never shown when cloud API keys are already configured or after `dismiss()`.
 */
export class UpgradeTipManager {
  readonly stateFilePath: string;
  private readonly hasCloudKeysProvider?: () => boolean;
  private state: PersistedUpgradeTipState;

  constructor(options: UpgradeTipManagerOptions = {}) {
    if (options.stateFilePath) {
      this.stateFilePath = path.resolve(options.stateFilePath);
    } else if (options.stateDir) {
      this.stateFilePath = path.join(path.resolve(options.stateDir), "upgrade-tip.json");
    } else {
      this.stateFilePath = path.join(
        path.dirname(getDefaultConfigPath()),
        "upgrade-tip.json",
      );
    }
    this.hasCloudKeysProvider = options.hasCloudKeys;
    this.state = this.loadState();
  }

  private resolveHasCloudKeys(explicit?: boolean): boolean {
    if (explicit !== undefined) return explicit;
    return this.hasCloudKeysProvider ? this.hasCloudKeysProvider() : false;
  }

  private loadState(): PersistedUpgradeTipState {
    if (!fs.existsSync(this.stateFilePath)) {
      return defaultState();
    }
    try {
      const raw = fs.readFileSync(this.stateFilePath, "utf8");
      const parsed = PersistedUpgradeTipStateSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : defaultState();
    } catch {
      return defaultState();
    }
  }

  private saveState(): void {
    const dir = path.dirname(this.stateFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    try {
      fs.renameSync(tmpPath, this.stateFilePath);
    } catch {
      fs.writeFileSync(
        this.stateFilePath,
        `${JSON.stringify(this.state, null, 2)}\n`,
        "utf8",
      );
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore temp cleanup errors.
      }
    }
  }

  /**
   * Returns current visibility & dismissal metadata for the upgrade tip.
   */
  getStatus(hasCloudKeysOverride?: boolean): UpgradeTipStatus {
    const hasCloudKeys = this.resolveHasCloudKeys(hasCloudKeysOverride);
    const visible = !hasCloudKeys && !this.state.dismissed && this.state.visible;
    return UpgradeTipStatusSchema.parse({
      visible,
      dismissed: this.state.dismissed,
      dismissedAt: this.state.dismissedAt,
      shownCount: this.state.shownCount,
      reason: this.state.reason,
      message: UPGRADE_TIP_COPY,
      hasCloudKeys,
      triggeredAt: this.state.triggeredAt,
    });
  }

  /**
   * Evaluates whether to show the one-time non-blocking tip after a local task run.
   */
  recordLocalTaskCompletion(
    input: LocalTaskCompletionInput,
  ): LocalTaskCompletionTipResult {
    const hasCloudKeys = this.resolveHasCloudKeys(input.hasCloudKeys);
    if (hasCloudKeys || this.state.dismissed || !input.localOnly) {
      return {
        shouldShow: false,
        tip: null,
        status: this.getStatus(hasCloudKeys),
      };
    }

    let triggerReason: UpgradeTipReason | null = null;
    if (!this.state.firstCompletionTriggered) {
      triggerReason = "first_local_completion";
      this.state.firstCompletionTriggered = true;
    } else if (input.struggled) {
      triggerReason = "local_planner_struggled";
    }

    if (!triggerReason) {
      return {
        shouldShow: false,
        tip: null,
        status: this.getStatus(hasCloudKeys),
      };
    }

    const now = new Date().toISOString();
    this.state.visible = true;
    this.state.reason = triggerReason;
    this.state.shownCount += 1;
    this.state.triggeredAt = now;
    this.saveState();

    return {
      shouldShow: true,
      tip: UPGRADE_TIP_COPY,
      status: this.getStatus(hasCloudKeys),
    };
  }

  /**
   * Permanently dismisses the upgrade tip and persists the dismissal cleanly.
   */
  dismiss(hasCloudKeysOverride?: boolean): UpgradeTipStatus {
    const now = new Date().toISOString();
    this.state.dismissed = true;
    this.state.visible = false;
    this.state.dismissedAt = this.state.dismissedAt ?? now;
    this.saveState();
    return this.getStatus(hasCloudKeysOverride);
  }
}
