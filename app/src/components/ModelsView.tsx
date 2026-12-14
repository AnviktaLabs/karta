import React, { useState } from "react";
import type {
  BrainConfigState,
  BrainRole,
  HardwareTier,
  HardwareTierReport,
  LocalGgufSelection,
  ModelCatalogItem,
} from "../types/ipc";
import { ExternalLinkIcon, FolderIcon } from "./Icons";

interface ModelsViewProps {
  tierReport: HardwareTierReport;
  brainConfig: BrainConfigState;
  models: ModelCatalogItem[];
  customLocalGgufs: LocalGgufSelection[];
  modelsDir: string;
  onOverrideTier: (tier: HardwareTier) => Promise<void>;
  onSetRole: (role: BrainRole, model: string) => Promise<void>;
  onAcceptLicense: (modelId: string) => Promise<void>;
  onDownloadModel: (modelId: string) => Promise<void>;
  onBrowseLocalGguf: (role: BrainRole) => Promise<void>;
  onSelectLocalGgufPath: (filePath: string, role: BrainRole) => Promise<void>;
  onOpenExternalUrl: (url: string) => Promise<void>;
}

const TIER_OPTIONS: { id: HardwareTier; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "lite", label: "Lite 8 GB" },
  { id: "standard", label: "Standard 16 GB" },
  { id: "gpu", label: "GPU Boost" },
];

const CLOUD_PROVIDER_DEFAULT_MODELS: readonly [string, string][] = [
  ["google", "google:gemini-3.8-flash"],
  ["deepseek", "deepseek:deepseek-chat"],
  ["openai", "openai:gpt-5-mini"],
  ["anthropic", "anthropic:claude-sonnet-4-6"],
];

const ROLE_FIELDS = [
  {
    role: "fast" as const,
    title: "Fast role",
    hint: "Intent parsing & recipe steps (stays resident locally)",
  },
  {
    role: "planner" as const,
    title: "Planner role",
    hint: "Open-ended multi-step planning (local default, optional frontier)",
  },
  {
    role: "vision" as const,
    title: "Vision role",
    hint: "Screenshot grounding when DOM/UIA fail (Lite uses ask-user)",
  },
] as const;

function formatTierLabel(tier: HardwareTierReport["effectiveTier"]): string {
  if (tier === "lite") return "Lite 8 GB";
  if (tier === "standard") return "Standard 16 GB";
  return "GPU Boost";
}

interface ModelCatalogCardProps {
  model: ModelCatalogItem;
  checked: boolean;
  isDownloading: boolean;
  onToggleCheckbox: (model: ModelCatalogItem, checked: boolean) => Promise<void>;
  onDownload: (model: ModelCatalogItem) => Promise<void>;
  onOpenExternalUrl: (url: string) => Promise<void>;
}

const ModelCatalogCard: React.FC<ModelCatalogCardProps> = ({
  model,
  checked,
  isDownloading,
  onToggleCheckbox,
  onDownload,
  onOpenExternalUrl,
}) => {
  const isAccepted =
    !model.requiresDownloadAcceptance || model.licenseAccepted || checked;
  const checkboxId = `license-accept-${model.id}`;

  return (
    <article className="panel model-card">
      <div className="model-card-top">
        <div>
          <h3 className="model-title">{model.displayName}</h3>
          <code className="model-file">{model.ggufFile}</code>
        </div>
        <span className={`pill ${model.isOsiOpenSource ? "pill-safe" : "pill-warn"}`}>
          {model.licenseBadge}
        </span>
      </div>

      <p className="model-notes">{model.notes}</p>

      <dl className="model-specs">
        <div>
          <dt>Roles</dt>
          <dd>{model.roles.join(", ")}</dd>
        </div>
        <div>
          <dt>Min tier</dt>
          <dd>{model.minTier === "lite" ? "Lite 8 GB" : "Standard 16 GB"}</dd>
        </div>
        <div>
          <dt>RAM</dt>
          <dd>{model.approxRamGb}</dd>
        </div>
        <div>
          <dt>Download</dt>
          <dd>{model.approxDownloadGb}</dd>
        </div>
      </dl>

      <div className="licence-row">
        <a
          href={model.licenseUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="licence-link"
          onClick={(e) => {
            e.preventDefault();
            void onOpenExternalUrl(model.licenseUrl);
          }}
        >
          <span>Read {model.licenseBadge}</span>
          <ExternalLinkIcon size={12} />
        </a>
      </div>

      {model.requiresDownloadAcceptance ? (
        <label htmlFor={checkboxId} className="checkbox-label">
          <input
            id={checkboxId}
            type="checkbox"
            checked={isAccepted}
            onChange={(e) => void onToggleCheckbox(model, e.target.checked)}
          />
          <span>
            I accept the {model.licenseBadge} terms for {model.displayName}
          </span>
        </label>
      ) : (
        <p className="osi-note">
          OSI Apache-2.0 open-source weights — ready to download with no custom licence gate.
        </p>
      )}

      <div className="model-card-footer">
        <button
          type="button"
          className={`btn ${model.installed ? "btn-secondary" : "btn-primary"}`}
          disabled={!isAccepted || isDownloading}
          onClick={() => void onDownload(model)}
        >
          {model.installed
            ? "Downloaded"
            : isDownloading
              ? "Downloading…"
              : `Download ${model.displayName}`}
        </button>
        {model.installed && <span className="pill pill-safe">Installed locally</span>}
      </div>
    </article>
  );
};

export const ModelsView: React.FC<ModelsViewProps> = ({
  tierReport,
  brainConfig,
  models,
  customLocalGgufs,
  modelsDir,
  onOverrideTier,
  onSetRole,
  onAcceptLicense,
  onDownloadModel,
  onBrowseLocalGguf,
  onSelectLocalGgufPath,
  onOpenExternalUrl,
}) => {
  const [checkedLicenses, setCheckedLicenses] = useState<Record<string, boolean>>({});
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [localGgufRole, setLocalGgufRole] = useState<BrainRole>("fast");
  const [manualGgufPath, setManualGgufPath] = useState("");
  const [ggufFeedback, setGgufFeedback] = useState<string | null>(null);

  const tierLabel = formatTierLabel(tierReport.effectiveTier);

  const activeCtxSize =
    brainConfig.local.ctx_size === "auto"
      ? tierReport.recommendedCtxSize
      : brainConfig.local.ctx_size;

  const modelChoicesForRole = (role: "fast" | "planner" | "vision"): string[] => {
    const base = new Set<string>([
      "local:lfm3-1.7b",
      "local:lfm3-1.7b-q8",
      "local:gemma-4-e2b",
      "local:llama-3.2-3b",
    ]);
    if (role === "vision") {
      base.add("ask-user");
    }
    for (const custom of customLocalGgufs) {
      base.add(custom.modelSpec);
    }
    if (role !== "fast") {
      for (const [providerId, modelSpec] of CLOUD_PROVIDER_DEFAULT_MODELS) {
        if (brainConfig.configuredCloudProviders.includes(providerId)) {
          base.add(modelSpec);
        }
      }
    }
    const current = brainConfig.brain[role];
    if (current) base.add(current);
    return Array.from(base);
  };

  const handleCheckboxToggle = async (model: ModelCatalogItem, checked: boolean) => {
    setCheckedLicenses((prev) => ({ ...prev, [model.id]: checked }));
    if (checked && !model.licenseAccepted) {
      await onAcceptLicense(model.id);
    }
  };

  const handleDownloadClick = async (model: ModelCatalogItem) => {
    setDownloadingId(model.id);
    try {
      await onDownloadModel(model.id);
    } finally {
      setDownloadingId(null);
    }
  };

  const handleManualGgufSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualGgufPath.trim();
    if (!trimmed) return;
    await onSelectLocalGgufPath(trimmed, localGgufRole);
    setGgufFeedback(`Loaded on-disk GGUF for ${localGgufRole} role with no licence gate.`);
    setManualGgufPath("");
  };

  const handleBrowseClick = async () => {
    await onBrowseLocalGguf(localGgufRole);
    setGgufFeedback(`Loaded selected on-disk GGUF for ${localGgufRole} role with no licence gate.`);
  };

  return (
    <section className="view-stack">
      <div className="view-header">
        <div>
          <h1>Models & Brain Picker</h1>
          <p className="view-subtitle">
            Karta never bundles model weights. Accept custom model licences once before downloading,
            or load any GGUF already on disk with zero gate.
          </p>
        </div>
        <div className="header-meta-group">
          <span className="pill pill-accent">{tierLabel}</span>
          <code className="code-pill">ctx_size: {activeCtxSize}</code>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>Hardware tier & memory cap</h2>
            <p className="panel-desc">
              {tierReport.totalRamGb.toFixed(1)} GB total RAM ({tierReport.freeRamGb.toFixed(1)} GB
              free), {tierReport.cpuCores} CPU threads
              {tierReport.gpu.detected && tierReport.gpu.name
                ? `, GPU: ${tierReport.gpu.name}`
                : ", CPU-only"}
              .
            </p>
          </div>
          <div className="segmented-group" role="group" aria-label="Hardware tier selection">
            {TIER_OPTIONS.map((opt) => {
              const active = brainConfig.hardwareTier === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`seg-btn ${active ? "seg-btn-active" : ""}`}
                  aria-pressed={active}
                  onClick={() => void onOverrideTier(opt.id)}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <dl className="budget-grid">
          <div>
            <dt>Active context cap</dt>
            <dd>
              <code>--ctx-size {activeCtxSize}</code>
            </dd>
          </div>
          <div>
            <dt>Models peak RAM</dt>
            <dd>{tierReport.ramBudget.modelsPeakGb}</dd>
          </div>
          <div>
            <dt>Idle unload</dt>
            <dd>{tierReport.ramBudget.unloadIdleSeconds}s (ASR / TTS / Vision)</dd>
          </div>
          <div>
            <dt>Tray RAM rule</dt>
            <dd>Destroys WebView2 on minimize</dd>
          </div>
        </dl>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>Brain role routing</h2>
            <p className="panel-desc">
              Assign local GGUFs or configured <code>provider:model</code> specs per role. Lite tier
              defaults vision to <code>ask-user</code>.
            </p>
          </div>
          <code className="code-pill">{brainConfig.local.baseURL}</code>
        </div>

        <div className="role-grid">
          {ROLE_FIELDS.map(({ role, title, hint }) => (
            <div key={role} className="role-field">
              <div className="role-field-header">
                <label htmlFor={`role-${role}`} className="field-label">
                  {title}
                </label>
                <span id={`role-${role}-hint`} className="field-hint">
                  {hint}
                </span>
              </div>
              <select
                id={`role-${role}`}
                aria-describedby={`role-${role}-hint`}
                className="select-input"
                value={brainConfig.brain[role]}
                onChange={(e) => void onSetRole(role, e.target.value)}
              >
                {modelChoicesForRole(role).map((opt) => (
                  <option key={opt} value={opt}>
                    {opt === "ask-user" ? "ask-user (Lite: point / numbered marks)" : opt}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>
      </div>

      <div className="section-block">
        <div className="section-head-row">
          <div>
            <h2>Curated local GGUF models</h2>
            <p className="panel-desc">
              Weights download to <code>{modelsDir}</code>. Custom-licensed weights require a
              one-time acceptance check before download; Apache-2.0 weights require no extra gate.
            </p>
          </div>
        </div>

        <div className="model-grid">
          {models.map((model) => (
            <ModelCatalogCard
              key={model.id}
              model={model}
              checked={Boolean(checkedLicenses[model.id])}
              isDownloading={downloadingId === model.id}
              onToggleCheckbox={handleCheckboxToggle}
              onDownload={handleDownloadClick}
              onOpenExternalUrl={onOpenExternalUrl}
            />
          ))}
        </div>
      </div>

      {/* Use Local GGUF on Disk — Zero Licence Gate (§Decisions, §11 #5) */}
      <div className="panel local-gguf-panel">
        <div className="panel-head">
          <div>
            <h2>Use local GGUF on disk</h2>
            <p className="panel-desc">
              Point Karta at any <code>.gguf</code> weight file already stored on your computer. No
              licence checkbox gate applies to user-supplied files on disk.
            </p>
          </div>
          <span className="pill pill-safe">No licence gate</span>
        </div>

        <form className="gguf-form" onSubmit={handleManualGgufSubmit}>
          <div className="gguf-controls">
            <div className="gguf-role-select">
              <label htmlFor="local-gguf-role" className="field-label">
                Assign to role
              </label>
              <select
                id="local-gguf-role"
                className="select-input"
                value={localGgufRole}
                onChange={(e) => setLocalGgufRole(e.target.value as BrainRole)}
              >
                <option value="fast">fast</option>
                <option value="planner">planner</option>
                <option value="vision">vision</option>
              </select>
            </div>

            <div className="gguf-path-field">
              <label htmlFor="local-gguf-path" className="field-label">
                Local GGUF file path
              </label>
              <input
                id="local-gguf-path"
                type="text"
                className="text-input"
                value={manualGgufPath}
                onChange={(e) => setManualGgufPath(e.target.value)}
                placeholder="C:\Models\my-local-model.gguf"
              />
            </div>

            <div className="gguf-btn-group">
              <button type="button" className="btn btn-secondary" onClick={handleBrowseClick}>
                <FolderIcon size={15} />
                <span>Browse GGUF on disk</span>
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={manualGgufPath.trim().length === 0}
              >
                Load local GGUF
              </button>
            </div>
          </div>
        </form>

        {ggufFeedback && (
          <p className="status-feedback" role="status">
            {ggufFeedback}
          </p>
        )}

        {customLocalGgufs.length > 0 && (
          <ul className="gguf-list">
            {customLocalGgufs.map((g) => (
              <li key={g.filePath} className="gguf-list-item">
                <div>
                  <strong>{g.fileName}</strong>
                  <code className="code-pill">{g.modelSpec}</code>
                  <span className="hint-text">{g.filePath}</span>
                </div>
                <span className="pill pill-safe">On-disk GGUF (no gate)</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
};
