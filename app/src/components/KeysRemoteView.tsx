import React, { useState } from "react";
import { svgToSafeDataUri } from "../lib/qrSvg";
import {
  BUILT_IN_PROVIDERS,
  LOCAL_ONLY_ZERO_CLOUD_BADGE,
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  type BrainConfigState,
  type BuiltInProviderSpec,
  type CostGuardState,
  type ProviderKeyMetadata,
  type TelegramPairingTokenPayload,
  type TelegramStatus,
  type ThemePreference,
} from "../types/ipc";

const SWITCH_ATTR: Record<string, string> = { switch: "" };

const THEME_OPTIONS = [
  { id: "system" as const, label: "System" },
  { id: "light" as const, label: "Light" },
  { id: "dark" as const, label: "Dark" },
] as const;

interface PairingDetailsBoxProps {
  activePairing: TelegramPairingTokenPayload;
  copiedCode: boolean;
  onCopyCode: (text: string) => Promise<void>;
}

const PairingDetailsBox: React.FC<PairingDetailsBoxProps> = ({
  activePairing,
  copiedCode,
  onCopyCode,
}) => (
  <div className="pairing-box">
    <div className="pairing-qr-frame">
      <img
        src={svgToSafeDataUri(activePairing.qrSvg)}
        width={174}
        height={174}
        alt={`Telegram pairing QR code for @${activePairing.botUsername}`}
        className="pairing-qr-img"
      />
    </div>
    <div className="pairing-details">
      <h3>Scan QR or send pairing code</h3>
      <p className="panel-desc">
        Single-use cryptographic challenge valid for{" "}
        {Math.round(activePairing.ttlSeconds / 60)} minutes.
      </p>

      <div className="copy-code-row">
        <code className="pairing-code">{activePairing.startCommand}</code>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void onCopyCode(activePairing.startCommand)}
        >
          {copiedCode ? "Copied" : "Copy code"}
        </button>
      </div>

      <p className="hint-text">
        Deep link: <code>{activePairing.deepLink}</code>
      </p>
    </div>
  </div>
);

interface BuiltInProviderRowProps {
  spec: BuiltInProviderSpec;
  meta: ProviderKeyMetadata | undefined;
  draftValue: string;
  saving: boolean;
  onDraftChange: (providerId: string, value: string) => void;
  onSave: (providerId: string) => Promise<void>;
  onDelete: (providerId: string) => Promise<void>;
}

const BuiltInProviderRow: React.FC<BuiltInProviderRowProps> = ({
  spec,
  meta,
  draftValue,
  saving,
  onDraftChange,
  onSave,
  onDelete,
}) => {
  const configured = Boolean(meta?.configured);
  const inputId = `api-key-${spec.id}`;
  return (
    <div className="provider-row">
      <div className="provider-info">
        <label htmlFor={inputId} className="field-label">
          {spec.displayName}
        </label>
        <span id={`${inputId}-hint`} className="field-hint">
          Example: <code>{spec.exampleModel}</code>
          {configured && meta?.maskedPreview
            ? ` — Stored (${meta.maskedPreview})`
            : " — Not set (offline)"}
        </span>
      </div>

      <div className="provider-actions">
        <input
          id={inputId}
          type="password"
          autoComplete="new-password"
          aria-describedby={`${inputId}-hint`}
          className="text-input key-input"
          value={draftValue}
          onChange={(e) => onDraftChange(spec.id, e.target.value)}
          placeholder={
            configured ? "Enter new key to replace" : `Paste ${spec.displayName} API key`
          }
        />
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={saving || draftValue.trim().length === 0}
          onClick={() => void onSave(spec.id)}
        >
          Save
          <span className="visually-hidden"> {spec.displayName} key</span>
        </button>
        {configured && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void onDelete(spec.id)}
          >
            Remove
            <span className="visually-hidden"> {spec.displayName} key</span>
          </button>
        )}
      </div>
    </div>
  );
};

interface KeysRemoteViewProps {
  keys: ProviderKeyMetadata[];
  localOnlyMode: boolean;
  brainConfig: BrainConfigState;
  costGuard: CostGuardState;
  telegram: TelegramStatus;
  themePreference: ThemePreference;
  onSaveKey: (provider: string, apiKey: string) => Promise<void>;
  onDeleteKey: (provider: string) => Promise<void>;
  onUpdateCostGuard: (params: {
    enabled?: boolean;
    daily_token_cap?: number;
    daily_inr_cap?: number;
  }) => Promise<void>;
  onStartTelegramPairing: () => Promise<void>;
  onToggleTelegramScreenshots: (enabled: boolean) => Promise<void>;
  onUnpairTelegramDevice: (telegramUserId: string) => Promise<void>;
  onThemeChange: (pref: ThemePreference) => void;
}

export const KeysRemoteView: React.FC<KeysRemoteViewProps> = ({
  keys,
  localOnlyMode,
  brainConfig,
  costGuard,
  telegram,
  themePreference,
  onSaveKey,
  onDeleteKey,
  onUpdateCostGuard,
  onStartTelegramPairing,
  onToggleTelegramScreenshots,
  onUnpairTelegramDevice,
  onThemeChange,
}) => {
  const [draftKeys, setDraftKeys] = useState<Record<string, string>>({});
  const [savingProvider, setSavingProvider] = useState<string | null>(null);
  const [tokenCapInput, setTokenCapInput] = useState(
    String(costGuard.costGuard.daily_token_cap),
  );
  const [inrCapInput, setInrCapInput] = useState(String(costGuard.costGuard.daily_inr_cap));
  const [customAlias, setCustomAlias] = useState("");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customKey, setCustomKey] = useState("");
  const [copiedCode, setCopiedCode] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const keyLookup = new Map(keys.map((k) => [k.provider, k]));

  const handleSaveBuiltInKey = async (providerId: string) => {
    const value = (draftKeys[providerId] ?? "").trim();
    if (!value) return;
    setSavingProvider(providerId);
    try {
      await onSaveKey(providerId, value);
      setDraftKeys((prev) => ({ ...prev, [providerId]: "" }));
      setStatusMessage(`Saved ${providerId} API key in Windows Credential Manager.`);
    } finally {
      setSavingProvider(null);
    }
  };

  const handleSaveCustomProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    const alias = customAlias.trim().toLowerCase();
    const keyVal = customKey.trim();
    if (!alias || !keyVal) return;
    await onSaveKey(alias, keyVal);
    setStatusMessage(
      `Saved key for custom endpoint ${alias}${customBaseUrl ? ` (${customBaseUrl.trim()})` : ""} in Windows Credential Manager.`,
    );
    setCustomAlias("");
    setCustomBaseUrl("");
    setCustomKey("");
  };

  const handleSaveCostCaps = async (e: React.FormEvent) => {
    e.preventDefault();
    const tokens = Number.parseInt(tokenCapInput, 10);
    const inr = Number.parseFloat(inrCapInput);
    if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(inr) || inr <= 0) return;
    await onUpdateCostGuard({
      enabled: costGuard.costGuard.enabled,
      daily_token_cap: tokens,
      daily_inr_cap: inr,
    });
    setStatusMessage("Updated Cost Guard daily limits.");
  };

  const handleCopyPairingCode = async (text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // Clipboard may be restricted in headless previews.
    }
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 1800);
  };

  return (
    <section className="view-stack">
      <div className="view-header">
        <div>
          <h1>Keys, Cost Guard & Telegram Remote</h1>
          <p className="view-subtitle">
            Store optional cloud API keys in Windows Credential Manager, cap cloud spending, and
            pair your phone over Telegram.
          </p>
        </div>
        <span className={`pill ${localOnlyMode ? "pill-safe" : "pill-accent"}`}>
          {LOCAL_ONLY_ZERO_CLOUD_BADGE}
        </span>
      </div>

      {statusMessage && (
        <div className="banner banner-tip" role="status">
          <div className="banner-body">
            <p className="banner-copy">{statusMessage}</p>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setStatusMessage(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Telegram Remote Pairing (§5.5) */}
      <div className="panel telegram-panel">
        <div className="panel-head">
          <div>
            <h2>Telegram Remote Pairing</h2>
            <p className="panel-desc">
              Control Karta remotely when away from your PC. Bot token stays encrypted in Windows
              Vault; only paired Telegram user IDs can issue commands or approve actions.
            </p>
          </div>
          <span className={`pill ${telegram.running ? "pill-safe" : "pill-neutral"}`}>
            {telegram.running ? `Bot @${telegram.botUsername ?? "karta"}` : "Bot stopped"}
          </span>
        </div>

        {/* §5.5 Prominent plain Telegram privacy warning */}
        <div className="banner banner-warn telegram-privacy-warning" role="note">
          <div className="banner-body">
            <strong className="banner-title">Telegram privacy notice</strong>
            <p className="banner-copy">
              {telegram.privacyNotice || TELEGRAM_PRIVACY_NOTICE_TEXT}
            </p>
          </div>
        </div>

        <div className="telegram-controls-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void onStartTelegramPairing()}
          >
            Start Pairing
          </button>

          <label htmlFor="telegram-screenshot-toggle" className="switch-row">
            <input
              id="telegram-screenshot-toggle"
              type="checkbox"
              role="switch"
              {...SWITCH_ATTR}
              checked={telegram.screenshotRepliesEnabled}
              onChange={(e) => void onToggleTelegramScreenshots(e.target.checked)}
            />
            <span className="switch-label-copy">
              <strong>Screenshot replies</strong>
              <span className="field-hint">
                Send redacted numbered-mark screenshots over Telegram (turn off for text-only
                replies).
              </span>
            </span>
          </label>
        </div>

        {telegram.activePairing && (
          <PairingDetailsBox
            activePairing={telegram.activePairing}
            copiedCode={copiedCode}
            onCopyCode={handleCopyPairingCode}
          />
        )}

        <div className="paired-devices-section">
          <h3>Paired Telegram devices ({telegram.pairedDevices.length})</h3>
          {telegram.pairedDevices.length === 0 ? (
            <p className="empty-state">
              No Telegram devices paired. Click Start Pairing above to link your phone.
            </p>
          ) : (
            <ul className="device-list">
              {telegram.pairedDevices.map((dev) => (
                <li key={dev.telegramUserId} className="device-row">
                  <div>
                    <strong>{dev.label || dev.username || `User ${dev.telegramUserId}`}</strong>
                    <div className="device-meta-row hint-text">
                      <span>
                        Telegram ID <code>{dev.telegramUserId}</code>
                      </span>
                      <span>Paired {dev.pairedAt.slice(0, 10)}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void onUnpairTelegramDevice(dev.telegramUserId)}
                  >
                    Unpair
                    <span className="visually-hidden">
                      {" "}
                      {dev.label || dev.telegramUserId}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>Cloud provider API keys (optional)</h2>
            <p className="panel-desc">
              Write-only fields stored in Windows Credential Manager via Karta Vault. Plaintext keys
              are never written to disk or read back over RPC.
            </p>
          </div>
          <span className={`pill ${localOnlyMode ? "pill-safe" : "pill-accent"}`}>
            {localOnlyMode
              ? "0 keys — 100% local"
              : `${keys.filter((k) => k.configured).length} configured`}
          </span>
        </div>

        <div className="provider-list">
          {BUILT_IN_PROVIDERS.map((spec) => (
            <BuiltInProviderRow
              key={spec.id}
              spec={spec}
              meta={keyLookup.get(spec.id)}
              draftValue={draftKeys[spec.id] ?? ""}
              saving={savingProvider === spec.id}
              onDraftChange={(providerId, value) =>
                setDraftKeys((prev) => ({ ...prev, [providerId]: value }))
              }
              onSave={handleSaveBuiltInKey}
              onDelete={onDeleteKey}
            />
          ))}
        </div>

        <div className="subpanel">
          <h3>Custom OpenAI-compatible & LiteLLM endpoints</h3>
          <p className="panel-desc">
            Add OpenRouter, Together, vLLM, Ollama, or a local LiteLLM proxy. Configured in{" "}
            <code>config.yaml</code> under <code>custom_providers</code>:
          </p>
          <div className="endpoint-pills">
            {Object.entries(brainConfig.customProviders).map(([alias, cfg]) => (
              <code key={alias} className="code-pill">
                {alias}: {cfg.baseURL}
              </code>
            ))}
          </div>

          <form className="custom-endpoint-form" onSubmit={handleSaveCustomProvider}>
            <div>
              <label htmlFor="custom-provider-alias" className="field-label">
                Provider alias
              </label>
              <input
                id="custom-provider-alias"
                type="text"
                className="text-input"
                value={customAlias}
                onChange={(e) => setCustomAlias(e.target.value)}
                placeholder="openrouter or litellm"
              />
            </div>
            <div>
              <label htmlFor="custom-provider-url" className="field-label">
                Base URL
              </label>
              <input
                id="custom-provider-url"
                type="url"
                className="text-input"
                value={customBaseUrl}
                onChange={(e) => setCustomBaseUrl(e.target.value)}
                placeholder="http://127.0.0.1:4000/v1"
              />
            </div>
            <div>
              <label htmlFor="custom-provider-key" className="field-label">
                Vault API key
              </label>
              <input
                id="custom-provider-key"
                type="password"
                autoComplete="new-password"
                className="text-input"
                value={customKey}
                onChange={(e) => setCustomKey(e.target.value)}
                placeholder="Write-only secret"
              />
            </div>
            <div className="custom-endpoint-submit">
              <button
                type="submit"
                className="btn btn-secondary"
                disabled={!customAlias.trim() || !customKey.trim()}
              >
                Save endpoint key
              </button>
            </div>
          </form>
        </div>
      </div>

      <div className="two-col-grid">
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2>Cost Guard</h2>
              <p className="panel-desc">
                Optional daily ceiling for cloud models. Local models always cost ₹0.
              </p>
            </div>
            <span className="pill pill-neutral">
              Today: {costGuard.todayTokens.toLocaleString()} tokens / ₹{costGuard.todayInr.toFixed(2)}
            </span>
          </div>

          <form className="cost-form" onSubmit={handleSaveCostCaps}>
            <label htmlFor="cost-guard-enabled" className="switch-row">
              <input
                id="cost-guard-enabled"
                type="checkbox"
                role="switch"
                {...SWITCH_ATTR}
                checked={costGuard.costGuard.enabled}
                onChange={(e) =>
                  void onUpdateCostGuard({ enabled: e.target.checked })
                }
              />
              <span className="switch-label-copy">
                <strong>Enable daily cloud cap</strong>
                <span className="field-hint">
                  Automatically falls back to local models when either daily limit is reached.
                </span>
              </span>
            </label>

            <div className="cost-input-row">
              <div>
                <label htmlFor="daily-token-cap" className="field-label">
                  Daily token cap
                </label>
                <input
                  id="daily-token-cap"
                  type="number"
                  min={1000}
                  step={10000}
                  className="text-input"
                  value={tokenCapInput}
                  onChange={(e) => setTokenCapInput(e.target.value)}
                />
              </div>

              <div>
                <label htmlFor="daily-inr-cap" className="field-label">
                  Daily ₹ cap (INR)
                </label>
                <input
                  id="daily-inr-cap"
                  type="number"
                  min={1}
                  step={10}
                  className="text-input"
                  value={inrCapInput}
                  onChange={(e) => setInrCapInput(e.target.value)}
                />
              </div>
            </div>

            <button type="submit" className="btn btn-secondary">
              Save Cost Guard limits
            </button>
          </form>
        </div>

        <div className="panel">
          <div className="panel-head">
            <div>
              <h2>Appearance</h2>
              <p className="panel-desc">
                Follows your Windows color scheme by default, or pin light or dark studio themes.
              </p>
            </div>
          </div>

          <div className="segmented-group" role="group" aria-label="Theme preference">
            {THEME_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`seg-btn ${themePreference === opt.id ? "seg-btn-active" : ""}`}
                aria-pressed={themePreference === opt.id}
                onClick={() => onThemeChange(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
};
