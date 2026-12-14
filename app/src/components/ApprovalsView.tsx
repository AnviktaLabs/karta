import React from "react";
import {
  T3_UI_APPROVAL_NOTICE,
  type DesktopApprovalItem,
  type DesktopHandoverItem,
} from "../types/ipc";

interface ApprovalsViewProps {
  approvals: DesktopApprovalItem[];
  handovers: DesktopHandoverItem[];
  onRespondApproval: (approval: DesktopApprovalItem, approved: boolean) => Promise<void>;
  onRespondHandover: (handoverId: string, action: "continue" | "abort") => Promise<void>;
}

interface PendingApprovalCardProps {
  item: DesktopApprovalItem;
  onRespond: (approval: DesktopApprovalItem, approved: boolean) => Promise<void>;
}

const PendingApprovalCard: React.FC<PendingApprovalCardProps> = ({ item, onRespond }) => {
  const isT3 = item.tier === "T3";
  return (
    <article
      className={`panel approval-card ${isT3 ? "approval-card-t3" : "approval-card-t2"}`}
    >
      <div className="approval-head">
        <div className="badge-row">
          <span className={`pill ${isT3 ? "pill-danger" : "pill-warn"}`}>
            {isT3 ? "T3 Financial / Identity" : "T2 Consequential"}
          </span>
          {item.domainOrApp && <code className="code-pill">{item.domainOrApp}</code>}
          <code className="code-pill">{item.action.type}</code>
        </div>
        <time className="meta-time">{item.createdAt.slice(11, 19)} UTC</time>
      </div>

      <h3 className="approval-title">{item.reason}</h3>
      <p className="approval-hinglish" lang="hi">
        {item.summaryHinglish}
      </p>

      {item.targetDescription && (
        <dl className="kv-inline">
          <div>
            <dt>Target element</dt>
            <dd>{item.targetDescription}</dd>
          </div>
          {item.url && (
            <div>
              <dt>Origin URL</dt>
              <dd>
                <code>{item.url}</code>
              </dd>
            </div>
          )}
        </dl>
      )}

      {isT3 ? (
        <div className="t3-policy-notice" role="note">
          <strong>T3 safety lock:</strong> {T3_UI_APPROVAL_NOTICE}
        </div>
      ) : (
        <p className="t2-policy-note">
          Eligible for UI, Telegram button, or Push-to-Talk voice approval (never always-on).
        </p>
      )}

      <div className="action-row">
        <button
          type="button"
          className={`btn ${isT3 ? "btn-danger-solid" : "btn-primary"}`}
          onClick={() => void onRespond(item, true)}
        >
          Approve
          <span className="visually-hidden"> {item.reason}</span>
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void onRespond(item, false)}
        >
          Reject
          <span className="visually-hidden"> {item.reason}</span>
        </button>
      </div>
    </article>
  );
};

interface HandoverCardProps {
  handover: DesktopHandoverItem;
  onRespond: (handoverId: string, action: "continue" | "abort") => Promise<void>;
}

const HandoverCard: React.FC<HandoverCardProps> = ({ handover, onRespond }) => (
  <article className="panel handover-card">
    <div className="approval-head">
      <div className="badge-row">
        <span className="pill pill-warn">Handover: {handover.reason.toUpperCase()}</span>
        {handover.url && <code className="code-pill">{handover.url}</code>}
      </div>
      <time className="meta-time">{handover.createdAt.slice(11, 19)} UTC</time>
    </div>

    <h3 className="approval-title">{handover.message}</h3>
    <p className="approval-hinglish" lang="hi">
      {handover.messageHinglish}
    </p>

    {handover.windowTitle && (
      <p className="hint-text">Target window: {handover.windowTitle}</p>
    )}

    <div className="action-row">
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => void onRespond(handover.handoverId, "continue")}
      >
        Continue
      </button>
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => void onRespond(handover.handoverId, "abort")}
      >
        Abort task
      </button>
    </div>
  </article>
);

export const ApprovalsView: React.FC<ApprovalsViewProps> = ({
  approvals,
  handovers,
  onRespondApproval,
  onRespondHandover,
}) => {
  const pendingApprovals = approvals.filter((a) => a.status === "pending");
  const resolvedApprovals = approvals.filter((a) => a.status !== "pending");
  const waitingHandovers = handovers.filter((h) => h.status === "waiting");

  return (
    <section className="view-stack">
      <div className="view-header">
        <div>
          <h1>Approvals & Handovers</h1>
          <p className="view-subtitle">
            Consequential (T2) and financial or identity (T3) actions pause here until you confirm.
            OTPs and CAPTCHAs are always handed over to you.
          </p>
        </div>
        <div className="header-meta-group">
          <span className="pill pill-warn">{pendingApprovals.length} pending approvals</span>
          <span className="pill pill-neutral">{waitingHandovers.length} handovers</span>
        </div>
      </div>

      <div className="section-block">
        <h2>Pending approvals</h2>

        {pendingApprovals.length === 0 ? (
          <div className="panel empty-panel">
            <p className="empty-state">
              No actions are waiting for approval. T0 read and T1 reversible actions run inside the
              frozen Task Envelope automatically.
            </p>
          </div>
        ) : (
          <div className="card-stack">
            {pendingApprovals.map((item) => (
              <PendingApprovalCard
                key={item.approvalId}
                item={item}
                onRespond={onRespondApproval}
              />
            ))}
          </div>
        )}
      </div>

      <div className="section-block">
        <h2>OTP, CAPTCHA & Login Handovers</h2>

        {waitingHandovers.length === 0 ? (
          <div className="panel empty-panel">
            <p className="empty-state">No tasks are waiting for human handover right now.</p>
          </div>
        ) : (
          <div className="card-stack">
            {waitingHandovers.map((ho) => (
              <HandoverCard key={ho.handoverId} handover={ho} onRespond={onRespondHandover} />
            ))}
          </div>
        )}
      </div>

      {resolvedApprovals.length > 0 && (
        <details className="panel details-panel">
          <summary>Recent approval decisions ({resolvedApprovals.length})</summary>
          <ul className="resolved-list">
            {resolvedApprovals.map((item) => (
              <li key={item.approvalId} className="resolved-row">
                <span>
                  <strong>{item.tier}</strong> {item.reason}
                </span>
                <span
                  className={`pill ${item.status === "approved" ? "pill-safe" : "pill-neutral"}`}
                >
                  {item.status}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
};
