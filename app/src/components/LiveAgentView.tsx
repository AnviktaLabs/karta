import React from "react";
import { getPreviewRedactedScreenshotDataUri } from "../lib/previewScreenshot";
import type { DesktopHandoverItem, DesktopTaskDetail, DesktopTaskSummary } from "../types/ipc";

interface LiveAgentViewProps {
  tasks: DesktopTaskSummary[];
  selectedTask: DesktopTaskDetail | null;
  activeHandovers: DesktopHandoverItem[];
  onSelectTask: (taskId: string) => Promise<void>;
  onHandoverAction: (handoverId: string, action: "continue" | "abort") => Promise<void>;
}

function renderCodePills(items: string[]) {
  return items.map((item) => (
    <code key={item} className="code-pill">
      {item}
    </code>
  ));
}

export const LiveAgentView: React.FC<LiveAgentViewProps> = ({
  tasks,
  selectedTask,
  activeHandovers,
  onSelectTask,
  onHandoverAction,
}) => {
  const activeHandover =
    activeHandovers.find((h) => h.taskId === selectedTask?.taskId) ?? activeHandovers[0] ?? null;

  const screenshotSrc = selectedTask?.lastRedactedScreenshotBase64
    ? `data:image/png;base64,${selectedTask.lastRedactedScreenshotBase64}`
    : getPreviewRedactedScreenshotDataUri();

  return (
    <section className="view-stack">
      <div className="view-header">
        <div>
          <h1>Live Agent View</h1>
          <p className="view-subtitle">
            Inspect the frozen Task Envelope, step-by-step model provenance, and redacted screen
            observations in real time.
          </p>
        </div>
        {tasks.length > 0 && (
          <div className="header-select-wrap">
            <label htmlFor="live-task-select" className="field-label-inline">
              Task
            </label>
            <select
              id="live-task-select"
              className="select-input"
              value={selectedTask?.taskId ?? ""}
              onChange={(e) => void onSelectTask(e.target.value)}
            >
              {tasks.map((t) => (
                <option key={t.taskId} value={t.taskId}>
                  {t.command.slice(0, 56)} ({t.status.replace("_", " ")})
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {activeHandover && (
        <div className="banner banner-warn" role="alert">
          <div className="banner-body">
            <strong className="banner-title">
              Execution paused for {activeHandover.reason.toUpperCase()} handover
            </strong>
            <p className="banner-copy">
              <span lang="hi">{activeHandover.messageHinglish}</span>
            </p>
          </div>
          <div className="banner-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void onHandoverAction(activeHandover.handoverId, "continue")}
            >
              Continue task
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void onHandoverAction(activeHandover.handoverId, "abort")}
            >
              Abort
            </button>
          </div>
        </div>
      )}

      {/* Frozen Task Envelope Summary (§5.3) */}
      {selectedTask?.envelope && (
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2>Frozen Task Envelope</h2>
              <p className="panel-desc">
                Enforced deterministically in Core code. Untrusted web or MCP content cannot widen
                this scope.
              </p>
            </div>
            <span className="pill pill-accent">Max tier: {selectedTask.envelope.maxTier}</span>
          </div>

          <dl className="envelope-grid">
            <div>
              <dt>Allowed domains</dt>
              <dd>{renderCodePills(selectedTask.envelope.allowedDomains)}</dd>
            </div>
            <div>
              <dt>Allowed apps</dt>
              <dd>{renderCodePills(selectedTask.envelope.allowedApps)}</dd>
            </div>
            <div>
              <dt>Allowed tools</dt>
              <dd>{renderCodePills(selectedTask.envelope.allowedTools)}</dd>
            </div>
            <div>
              <dt>Step split</dt>
              <dd>
                <span className="metric-inline">
                  {selectedTask.localSteps} local / {selectedTask.cloudSteps} cloud
                </span>
              </dd>
            </div>
          </dl>
        </div>
      )}

      <div className="two-col-grid">
        <div className="panel">
          <div className="panel-head">
            <h2>Execution steps</h2>
            <span className="pill pill-neutral">
              {selectedTask?.steps.length ?? 0} recorded
            </span>
          </div>

          {selectedTask && selectedTask.steps.length > 0 ? (
            <ol className="step-list">
              {selectedTask.steps.map((step) => (
                <li key={`${step.taskId}-${step.stepIndex}`} className="step-row">
                  <div className="step-index" aria-hidden="true">
                    {step.stepIndex + 1}
                  </div>
                  <div className="step-body">
                    <div className="step-top">
                      <span className={`pill pill-phase-${step.phase}`}>{step.phase}</span>
                      {step.actionType && <code className="code-pill">{step.actionType}</code>}
                      {step.provider && step.modelId && (
                        <code className="code-pill code-pill-model">
                          {step.provider}:{step.modelId}
                        </code>
                      )}
                      {step.tier && <span className="pill pill-neutral">{step.tier}</span>}
                    </div>
                    <p className="step-summary">{step.summary}</p>
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <p className="empty-state">
              No active steps for this task yet. Submit a command in Chat to watch live execution.
            </p>
          )}
        </div>

        <div className="panel">
          <div className="panel-head">
            <div>
              <h2>Redacted observation frame</h2>
              <p className="panel-desc">
                Vault secret fields are blacked out in Rust before any frame reaches models, logs,
                or UI.
              </p>
            </div>
            <span className="pill pill-safe">Vault redacted</span>
          </div>

          <figure className="screenshot-figure">
            <img
              src={screenshotSrc}
              width={640}
              height={360}
              alt="Redacted Karta Edge browser frame showing search results with password input blacked out"
              className="screenshot-img"
            />
            <figcaption className="screenshot-caption">
              Karta dedicated Edge profile. Domain-bound password field masked as{" "}
              <code>[REDACTED: vault:irctc_pass]</code>; CAPTCHA region held for human handover.
            </figcaption>
          </figure>
        </div>
      </div>
    </section>
  );
};
