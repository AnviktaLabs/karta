import React, { useRef, useState } from "react";
import {
  CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  type ChatTimelineMessage,
  type CoreStatus,
  type DesktopHandoverItem,
  type UpgradeTipStatus,
} from "../types/ipc";
import { MicIcon } from "./Icons";

interface ChatViewProps {
  messages: ChatTimelineMessage[];
  coreStatus: CoreStatus;
  upgradeTip: UpgradeTipStatus;
  activeHandovers: DesktopHandoverItem[];
  pttHotkey: string;
  pttActive: boolean;
  onSubmitCommand: (command: string, source: "tauri" | "voice") => Promise<void>;
  onPttChange: (active: boolean) => void;
  onDismissUpgradeTip: () => Promise<void>;
  onNavigateKeys: () => void;
  onNavigateApprovals: () => void;
}

const QUICK_PROMPTS = [
  "Kal subah Delhi se Jaipur ki train dekho",
  "GST portal par 27AABCU9603R1ZM ka status check karo",
  "Downloads folder mein aaj ki PDF files list karo",
];

function formatMessageAuthor(msg: ChatTimelineMessage): string {
  if (msg.role === "notice") return "Safety notice";
  if (msg.role !== "user") return "Karta";
  if (msg.source === "voice") return "You (Push-to-Talk)";
  if (msg.source === "telegram") return "You (Telegram)";
  return "You";
}

export const ChatView: React.FC<ChatViewProps> = ({
  messages,
  coreStatus,
  upgradeTip,
  activeHandovers,
  pttHotkey,
  pttActive,
  onSubmitCommand,
  onPttChange,
  onDismissUpgradeTip,
  onNavigateKeys,
  onNavigateApprovals,
}) => {
  const [input, setInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      setInput("");
      await onSubmitCommand(trimmed, "tauri");
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * IME-safe Enter-to-submit for Hindi/Devanagari & Hinglish keyboards:
   * checks native `isComposing` + `keyCode === 229` fallback before submitting.
   */
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    formRef.current?.requestSubmit();
  };

  const handlePttRelease = async () => {
    if (!pttActive) return;
    onPttChange(false);
    if (input.trim()) {
      await onSubmitCommand(input.trim(), "voice");
      setInput("");
    }
  };

  return (
    <section className="view-stack">
      <div className="view-header">
        <div>
          <h1>Chat</h1>
          <p className="view-subtitle">
            Give commands in Hindi, Hinglish, or English. Tasks finish locally with no API keys
            required.
          </p>
        </div>
        <div className="header-meta-group">
          <span className="pill pill-safe">
            {coreStatus.localOnlyMode ? "Local-only active" : "Hybrid cloud enabled"}
          </span>
        </div>
      </div>

      {/* §2.3 One-time non-blocking frontier model upgrade tip */}
      {upgradeTip.visible && !upgradeTip.dismissed && (
        <aside className="banner banner-tip" role="status" aria-label="Optional frontier model tip">
          <div className="banner-body">
            <strong className="banner-title">Optional frontier upgrade</strong>
            <p className="banner-copy">{upgradeTip.message}</p>
          </div>
          <div className="banner-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={onNavigateKeys}>
              Add API Key
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void onDismissUpgradeTip()}
            >
              Dismiss
            </button>
          </div>
        </aside>
      )}

      {/* §1.1 Locked-PC inline notice */}
      {coreStatus.desktopLocked && (
        <div className="banner banner-warn" role="alert">
          <div className="banner-body">
            <strong className="banner-title">Windows session is locked</strong>
            <p className="banner-copy">
              <span lang="hi">{DESKTOP_LOCKED_MESSAGE_HINGLISH}</span> Browser, MCP, file, and
              sandboxed shell tasks continue working while locked.
            </p>
          </div>
        </div>
      )}

      {/* §5.1 Active CAPTCHA / OTP Handover inline notice */}
      {activeHandovers.length > 0 && (
        <div className="banner banner-warn" role="status">
          <div className="banner-body">
            <strong className="banner-title">
              Handover waiting ({activeHandovers[0].reason.toUpperCase()})
            </strong>
            <p className="banner-copy">
              <span lang="hi">
                {activeHandovers[0].messageHinglish || CAPTCHA_HANDOVER_MESSAGE_HINGLISH}
              </span>
            </p>
          </div>
          <div className="banner-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={onNavigateApprovals}>
              Review handover
            </button>
          </div>
        </div>
      )}

      <div className="chat-surface">
        <div className="chat-timeline" role="log" aria-live="polite" aria-label="Conversation history">
          {messages.map((msg) => (
            <article key={msg.id} className={`chat-item chat-item-${msg.role}`}>
              <div className="chat-item-meta">
                <span className="chat-author">{formatMessageAuthor(msg)}</span>
                {msg.modelBadge && <code className="code-pill">{msg.modelBadge}</code>}
                <time className="chat-time">{msg.timestamp}</time>
              </div>
              <p className="chat-text">{msg.text}</p>
            </article>
          ))}
        </div>

        <div className="quick-prompt-row" aria-label="Suggested commands">
          {QUICK_PROMPTS.map((prompt) => (
            <button
              key={prompt}
              type="button"
              className="chip-btn"
              onClick={() => setInput(prompt)}
            >
              {prompt}
            </button>
          ))}
        </div>

        <form ref={formRef} className="composer-form" onSubmit={handleSubmit}>
          <label htmlFor="chat-prompt" className="visually-hidden">
            Command for Karta in Hindi, Hinglish, or English
          </label>
          <textarea
            id="chat-prompt"
            className="composer-input"
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder='Type a command in Hindi, Hinglish, or English — e.g. "Kal subah Delhi se Jaipur ki train dekho"'
          />
          <div className="composer-footer">
            <div className="ptt-cluster">
              <button
                type="button"
                className={`btn ptt-btn ${pttActive ? "ptt-btn-active" : "btn-secondary"}`}
                aria-pressed={pttActive}
                onPointerDown={() => onPttChange(true)}
                onPointerUp={() => void handlePttRelease()}
                onPointerLeave={() => {
                  if (pttActive) onPttChange(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === " " || e.key === "Enter") {
                    e.preventDefault();
                    onPttChange(true);
                  }
                }}
                onKeyUp={(e) => {
                  if (e.key === " " || e.key === "Enter") {
                    e.preventDefault();
                    void handlePttRelease();
                  }
                }}
              >
                <MicIcon size={15} />
                <span>{pttActive ? "Listening (release to send)" : "Hold to speak"}</span>
              </button>
              <span className="hint-text">
                Push-to-talk only ({pttHotkey}). Microphone stays off when released.
              </span>
            </div>

            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || input.trim().length === 0}
            >
              {submitting ? "Sending…" : "Send command"}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
};
