import React, { useCallback, useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ApprovalsView } from "./components/ApprovalsView";
import { ChatView } from "./components/ChatView";
import {
  ActivityIcon,
  BrandMark,
  ChatIcon,
  CpuIcon,
  KeyIcon,
  ShieldIcon,
  StopOctagonIcon,
  TrayMinimizeIcon,
} from "./components/Icons";
import { KeysRemoteView } from "./components/KeysRemoteView";
import { LiveAgentView } from "./components/LiveAgentView";
import { ModelsView } from "./components/ModelsView";
import { createKartaClient, isTauriRuntime, type KartaClient } from "./lib/coreBridge";
import {
  CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
  type BrainConfigState,
  type BrainRole,
  type ChatTimelineMessage,
  type CoreStatus,
  type CostGuardState,
  type DesktopApprovalItem,
  type DesktopHandoverItem,
  type DesktopTaskDetail,
  type DesktopTaskSummary,
  type HardwareTier,
  type HardwareTierReport,
  type KillSwitchReport,
  type LocalGgufSelection,
  type ModelCatalogItem,
  type NavSection,
  type ProviderKeyMetadata,
  type ShellInfo,
  type TelegramStatus,
  type ThemePreference,
  type UpgradeTipStatus,
} from "./types/ipc";

interface AppProps {
  client?: KartaClient;
  initialSection?: NavSection;
}

const SECTION_TITLES: Record<NavSection, string> = {
  chat: "Chat | Karta",
  live: "Live Agent View | Karta",
  approvals: "Approvals & Handovers | Karta",
  models: "Models & Brain Picker | Karta",
  keys: "Keys, Cost Guard & Telegram | Karta",
};

const VALID_SECTIONS = new Set<NavSection>(["chat", "live", "approvals", "models", "keys"]);

function isNavSection(value: string | null): value is NavSection {
  return value !== null && VALID_SECTIONS.has(value as NavSection);
}

function resolveInitialSection(propSection?: NavSection): NavSection {
  if (propSection) return propSection;
  if (typeof window === "undefined") return "chat";
  const param = new URLSearchParams(window.location.search).get("view");
  return isNavSection(param) ? param : "chat";
}

function readStoredThemePreference(): ThemePreference {
  try {
    const stored = window.localStorage.getItem("karta-color-scheme");
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // ignore storage errors
  }
  return "system";
}

function applyThemePreference(pref: ThemePreference) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const content = pref === "system" ? "light dark" : pref;
  if (meta) {
    meta.setAttribute("content", content);
  }
  try {
    if (pref === "system") {
      window.localStorage.removeItem("karta-color-scheme");
    } else {
      window.localStorage.setItem("karta-color-scheme", pref);
    }
  } catch {
    // ignore storage errors
  }
}

export const App: React.FC<AppProps> = ({ client: injectedClient, initialSection }) => {
  const client = useMemo(() => injectedClient ?? createKartaClient(), [injectedClient]);

  const [section, setSection] = useState<NavSection>(() => resolveInitialSection(initialSection));
  const [themePref, setThemePref] = useState<ThemePreference>(() => readStoredThemePreference());
  const [loading, setLoading] = useState(true);
  const [coreOnline, setCoreOnline] = useState(true);
  const [shellInfo, setShellInfo] = useState<ShellInfo | null>(null);
  const [coreStatus, setCoreStatus] = useState<CoreStatus | null>(null);
  const [tierReport, setTierReport] = useState<HardwareTierReport | null>(null);
  const [brainConfig, setBrainConfig] = useState<BrainConfigState | null>(null);
  const [tasks, setTasks] = useState<DesktopTaskSummary[]>([]);
  const [selectedTask, setSelectedTask] = useState<DesktopTaskDetail | null>(null);
  const [approvals, setApprovals] = useState<DesktopApprovalItem[]>([]);
  const [handovers, setHandovers] = useState<DesktopHandoverItem[]>([]);
  const [models, setModels] = useState<ModelCatalogItem[]>([]);
  const [customLocalGgufs, setCustomLocalGgufs] = useState<LocalGgufSelection[]>([]);
  const [modelsDir, setModelsDir] = useState("%APPDATA%\\Karta\\models");
  const [keys, setKeys] = useState<ProviderKeyMetadata[]>([]);
  const [localOnlyMode, setLocalOnlyMode] = useState(true);
  const [costGuard, setCostGuard] = useState<CostGuardState | null>(null);
  const [telegram, setTelegram] = useState<TelegramStatus | null>(null);
  const [upgradeTip, setUpgradeTip] = useState<UpgradeTipStatus | null>(null);
  const [pttActive, setPttActive] = useState(false);
  const [killSwitchBanner, setKillSwitchBanner] = useState<KillSwitchReport | null>(null);
  const [messages, setMessages] = useState<ChatTimelineMessage[]>([
    {
      id: "m-1",
      role: "user",
      source: "tauri",
      text: "GST portal par 27AABCU9603R1ZM ka status check karo",
      timestamp: "05:24",
    },
    {
      id: "m-2",
      role: "assistant",
      text: "GSTIN 27AABCU9603R1ZM active hai (Regular taxpayer, Maharashtra). Completed using local model with zero cloud calls.",
      modelBadge: "local:lfm3-1.7b",
      timestamp: "05:24",
    },
    {
      id: "m-3",
      role: "user",
      source: "tauri",
      text: "Kal subah Delhi se Jaipur ki train dekho",
      timestamp: "05:40",
    },
    {
      id: "m-4",
      role: "assistant",
      text: "3 trains mili: 12015 Ajmer Shatabdi (06:05 NDLS, CC ₹755), 12986 Double Decker (17:35 DEE, CC ₹520). Vault password domain-bound and redacted.",
      modelBadge: "local:lfm3-1.7b",
      timestamp: "05:40",
    },
    {
      id: "m-5",
      role: "notice",
      noticeKind: "captcha_handover",
      text: CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
      timestamp: "05:40",
    },
  ]);

  const [announcement, setAnnouncement] = useState("");

  const announce = useCallback((text: string) => {
    setAnnouncement(text);
  }, []);

  useEffect(() => {
    document.title = SECTION_TITLES[section];
  }, [section]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === "karta-color-scheme") {
        const next = readStoredThemePreference();
        setThemePref(next);
        applyThemePreference(next);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [
        status,
        shell,
        tier,
        brain,
        taskRes,
        apprRes,
        hoRes,
        catRes,
        keysRes,
        cgRes,
        tgRes,
        tipRes,
      ] = await Promise.all([
        client.coreStatus(),
        client.getShellInfo(),
        client.tierDetect(),
        client.brainGetConfig(),
        client.taskList(),
        client.approvalList(true),
        client.handoverList(false),
        client.modelsCatalog(),
        client.keysList(),
        client.costGuardGet(),
        client.telegramStatus(),
        client.upgradeTipStatus(),
      ]);

      setCoreOnline(true);
      setCoreStatus(status);
      setShellInfo(shell);
      setTierReport(tier);
      setBrainConfig(brain);
      setTasks(taskRes.tasks);
      setApprovals(apprRes.approvals);
      setHandovers(hoRes.handovers);
      setModels(catRes.models);
      setCustomLocalGgufs(catRes.customLocalGgufs);
      setModelsDir(catRes.modelsDir);
      setKeys(keysRes.keys);
      setLocalOnlyMode(keysRes.localOnlyMode);
      setCostGuard(cgRes);
      setTelegram(tgRes);
      setUpgradeTip(tipRes);

      if (taskRes.tasks.length > 0) {
        const detail = await client.taskGet(taskRes.tasks[0].taskId);
        setSelectedTask(detail.task);
      }
    } catch {
      setCoreOnline(false);
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlistenKill: (() => void) | undefined;
    let unlistenPtt: (() => void) | undefined;
    let unlistenNav: (() => void) | undefined;

    void (async () => {
      unlistenKill = await listen<KillSwitchReport>("karta://kill-switch", (ev) => {
        setKillSwitchBanner(ev.payload);
        announce("Emergency stop triggered. All Karta tasks halted.");
        void refreshAll();
      });
      unlistenPtt = await listen<{ active: boolean }>("karta://ptt-state", (ev) => {
        setPttActive(ev.payload.active);
      });
      unlistenNav = await listen<string>("karta://navigate", (ev) => {
        if (isNavSection(ev.payload)) {
          setSection(ev.payload);
        }
      });
    })();

    return () => {
      unlistenKill?.();
      unlistenPtt?.();
      unlistenNav?.();
    };
  }, [announce, refreshAll]);

  const handleEmergencyStop = async () => {
    const report = await client.triggerKillSwitch(
      "tauri",
      "User clicked Emergency Stop (रुको)",
    );
    setKillSwitchBanner(report);
    setMessages((prev) => [
      ...prev,
      {
        id: `m-ks-${Date.now()}`,
        role: "notice",
        noticeKind: "kill_switch",
        text: `Emergency stop executed (${report.stageReached}, ${report.elapsedMs} ms). Stop event signaled and running tasks halted.`,
        timestamp: new Date().toTimeString().slice(0, 5),
      },
    ]);
    announce("Emergency stop triggered. All active tasks stopped.");
    await refreshAll();
  };

  const handleSubmitCommand = async (command: string, source: "tauri" | "voice") => {
    const nowTime = new Date().toTimeString().slice(0, 5);
    setMessages((prev) => [
      ...prev,
      {
        id: `m-u-${Date.now()}`,
        role: "user",
        source,
        text: command,
        timestamp: nowTime,
      },
    ]);
    const res = await client.taskSubmit(command, source);
    setMessages((prev) => [
      ...prev,
      {
        id: `m-a-${Date.now() + 1}`,
        role: res.refusedDueToLock ? "notice" : "assistant",
        noticeKind: res.refusedDueToLock ? "locked_pc" : undefined,
        text:
          res.messageHinglish ||
          res.task.replyHinglish ||
          `Task ${res.task.taskId} (${res.task.status})`,
        modelBadge: brainConfig?.brain.fast ?? "local:lfm3-1.7b",
        timestamp: nowTime,
      },
    ]);
    await refreshAll();
  };

  const handleSelectTask = async (taskId: string) => {
    const res = await client.taskGet(taskId);
    setSelectedTask(res.task);
  };

  const handleRespondApproval = async (approval: DesktopApprovalItem, approved: boolean) => {
    await client.approvalRespond({
      approvalId: approval.approvalId,
      approved,
      channel: "tauri",
      tier: approval.tier,
      nonce: approval.nonce,
      freshConfirmation: approval.tier === "T3" ? true : undefined,
    });
    announce(`${approval.tier} action ${approved ? "approved" : "rejected"}.`);
    await refreshAll();
  };

  const handleRespondHandover = async (handoverId: string, action: "continue" | "abort") => {
    await client.handoverContinue(handoverId, action);
    announce(action === "continue" ? "Task resumed after handover." : "Task aborted.");
    await refreshAll();
  };

  const handleOverrideTier = async (tier: HardwareTier) => {
    await client.tierDetect(tier);
    announce(`Hardware tier updated to ${tier}.`);
    await refreshAll();
  };

  const handleSetRole = async (role: BrainRole, model: string) => {
    await client.brainSetRole(role, model);
    announce(`Assigned ${model} to ${role} role.`);
    await refreshAll();
  };

  const handleAcceptLicense = async (modelId: string) => {
    await client.modelsAcceptLicense(modelId);
    await refreshAll();
  };

  const handleDownloadModel = async (modelId: string) => {
    await client.modelsStartDownload(modelId);
    announce(`Downloaded ${modelId} locally.`);
    await refreshAll();
  };

  const handleBrowseLocalGguf = async (role: BrainRole) => {
    const picked = await client.pickLocalGguf();
    if (!picked) return;
    await client.modelsSelectLocalGguf({
      filePath: picked.filePath,
      role,
      sizeBytes: picked.sizeBytes,
    });
    announce(`Loaded on-disk GGUF ${picked.fileName} with no licence gate.`);
    await refreshAll();
  };

  const handleSelectLocalGgufPath = async (filePath: string, role: BrainRole) => {
    await client.modelsSelectLocalGguf({ filePath, role });
    announce("Loaded on-disk GGUF with no licence gate.");
    await refreshAll();
  };

  const handleSaveKey = async (provider: string, apiKey: string) => {
    await client.keysSet(provider, apiKey);
    announce(`Saved API key for ${provider} in Windows Vault.`);
    await refreshAll();
  };

  const handleDeleteKey = async (provider: string) => {
    await client.keysDelete(provider);
    announce(`Removed API key for ${provider}.`);
    await refreshAll();
  };

  const handleUpdateCostGuard = async (params: {
    enabled?: boolean;
    daily_token_cap?: number;
    daily_inr_cap?: number;
  }) => {
    await client.costGuardSet(params);
    await refreshAll();
  };

  const handleStartTelegramPairing = async () => {
    await client.telegramPairStart();
    announce("Telegram pairing QR code generated.");
    await refreshAll();
  };

  const handleToggleTelegramScreenshots = async (enabled: boolean) => {
    await client.telegramSetScreenshots(enabled);
    announce(`Telegram screenshot replies turned ${enabled ? "on" : "off"}.`);
    await refreshAll();
  };

  const handleUnpairTelegramDevice = async (telegramUserId: string) => {
    await client.telegramUnpair(telegramUserId);
    announce("Unpaired Telegram device.");
    await refreshAll();
  };

  const handleDismissUpgradeTip = async () => {
    const updated = await client.upgradeTipDismiss();
    setUpgradeTip(updated);
    announce("Upgrade tip dismissed.");
  };

  const handleThemeChange = (pref: ThemePreference) => {
    setThemePref(pref);
    applyThemePreference(pref);
  };

  const pendingApprovalsCount = approvals.filter((a) => a.status === "pending").length;
  const waitingHandoversCount = handovers.filter((h) => h.status === "waiting").length;
  const approvalsBadge = pendingApprovalsCount + waitingHandoversCount;

  const tierShortLabel =
    tierReport?.effectiveTier === "lite"
      ? "Lite 8 GB"
      : tierReport?.effectiveTier === "standard"
        ? "Standard 16 GB"
        : "GPU Boost";

  const navItems: {
    id: NavSection;
    label: string;
    icon: React.ReactNode;
    badge?: number;
  }[] = [
    { id: "chat", label: "Chat", icon: <ChatIcon /> },
    {
      id: "live",
      label: "Live Agent",
      icon: <ActivityIcon />,
      badge: coreStatus?.activeTasks || undefined,
    },
    {
      id: "approvals",
      label: "Approvals",
      icon: <ShieldIcon />,
      badge: approvalsBadge || undefined,
    },
    { id: "models", label: "Models & Brain", icon: <CpuIcon /> },
    { id: "keys", label: "Keys & Remote", icon: <KeyIcon /> },
  ];

  return (
    <div className="app-shell">
      <a href="#workspace-main" className="skip-link visually-hidden">
        Skip to workspace content
      </a>

      <header className="top-bar">
        <div className="top-bar-brand">
          <span className="brand-mark-wrap">
            <BrandMark size={28} />
          </span>
          <div className="brand-title-group">
            <span className="brand-name">Karta</span>
            <span className="brand-devanagari" lang="hi">
              कर्ता
            </span>
          </div>
        </div>

        <div className="top-bar-status" aria-label="System status">
          <span className={`status-dot-pill ${coreOnline ? "status-ok" : "status-offline"}`}>
            <span className="status-dot" aria-hidden="true" />
            <span>
              {client.mode === "preview"
                ? "Core ready (preview)"
                : coreOnline
                  ? "Core connected"
                  : "Core offline"}
            </span>
          </span>

          <span className="pill pill-accent">{tierShortLabel}</span>

          <span className="brain-summary-pill">
            Brain:{" "}
            <code>
              {brainConfig ? `${brainConfig.brain.fast}` : "local:lfm3-1.7b"}
            </code>
          </span>
        </div>

        <div className="top-bar-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm tray-btn"
            onClick={() => void client.minimizeToTray()}
            title="Minimize to system tray and release WebView2 RAM (Lite tier)"
          >
            <TrayMinimizeIcon size={14} />
            <span>Tray</span>
          </button>

          <button
            type="button"
            className="btn btn-emergency"
            onClick={() => void handleEmergencyStop()}
          >
            <StopOctagonIcon size={15} />
            <span>
              Emergency Stop / <span lang="hi">रुको</span>
            </span>
            <kbd className="hotkey-badge">Ctrl+Shift+K</kbd>
          </button>
        </div>
      </header>

      <div className="shell-body">
        <aside className="sidebar">
          <nav aria-label="Workspace">
            <ul className="nav-list">
              {navItems.map((item) => {
                const active = section === item.id;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      className={`nav-btn ${active ? "nav-btn-active" : ""}`}
                      aria-current={active ? "page" : undefined}
                      onClick={() => setSection(item.id)}
                    >
                      <span className="nav-btn-left">
                        {item.icon}
                        <span>{item.label}</span>
                      </span>
                      {item.badge !== undefined && item.badge > 0 && (
                        <span className="nav-badge">{item.badge}</span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

          <div className="sidebar-footer">
            <div className="privacy-card">
              <strong className="privacy-title">
                {localOnlyMode ? "100% local mode" : "Hybrid mode"}
              </strong>
              <p className="privacy-copy">
                {localOnlyMode
                  ? "No API keys configured — zero cloud requests."
                  : "Optional cloud key active alongside local LFM3."}
              </p>
            </div>
            {shellInfo && (
              <p className="shell-meta">
                IPC: <code>{shellInfo.pipeName.replace("\\\\.\\pipe\\", "")}</code>
              </p>
            )}
          </div>
        </aside>

        <main id="workspace-main" className="workspace-main" tabIndex={-1}>
          {killSwitchBanner && (
            <div className="banner banner-danger" role="alert">
              <div className="banner-body">
                <strong className="banner-title">
                  Kill Switch activated ({killSwitchBanner.stageReached})
                </strong>
                <p className="banner-copy">
                  {killSwitchBanner.reason} — Stop event signaled:{" "}
                  {killSwitchBanner.stopEventSignaled ? "yes" : "no"}, elapsed{" "}
                  {killSwitchBanner.elapsedMs} ms. Running tasks halted with zero orphan child
                  processes.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setKillSwitchBanner(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          {loading || !coreStatus || !tierReport || !brainConfig || !costGuard || !telegram || !upgradeTip ? (
            <div className="panel">
              <p className="empty-state">Connecting to Karta local core…</p>
            </div>
          ) : (
            <>
              {section === "chat" && (
                <ChatView
                  messages={messages}
                  coreStatus={coreStatus}
                  upgradeTip={upgradeTip}
                  activeHandovers={handovers.filter((h) => h.status === "waiting")}
                  pttHotkey={shellInfo?.pttHotkey ?? "Alt+Space"}
                  pttActive={pttActive}
                  onSubmitCommand={handleSubmitCommand}
                  onPttChange={setPttActive}
                  onDismissUpgradeTip={handleDismissUpgradeTip}
                  onNavigateKeys={() => setSection("keys")}
                  onNavigateApprovals={() => setSection("approvals")}
                />
              )}

              {section === "live" && (
                <LiveAgentView
                  tasks={tasks}
                  selectedTask={selectedTask}
                  activeHandovers={handovers.filter((h) => h.status === "waiting")}
                  onSelectTask={handleSelectTask}
                  onHandoverAction={handleRespondHandover}
                />
              )}

              {section === "approvals" && (
                <ApprovalsView
                  approvals={approvals}
                  handovers={handovers}
                  onRespondApproval={handleRespondApproval}
                  onRespondHandover={handleRespondHandover}
                />
              )}

              {section === "models" && (
                <ModelsView
                  tierReport={tierReport}
                  brainConfig={brainConfig}
                  models={models}
                  customLocalGgufs={customLocalGgufs}
                  modelsDir={modelsDir}
                  onOverrideTier={handleOverrideTier}
                  onSetRole={handleSetRole}
                  onAcceptLicense={handleAcceptLicense}
                  onDownloadModel={handleDownloadModel}
                  onBrowseLocalGguf={handleBrowseLocalGguf}
                  onSelectLocalGgufPath={handleSelectLocalGgufPath}
                  onOpenExternalUrl={(url) => client.openExternalUrl(url)}
                />
              )}

              {section === "keys" && (
                <KeysRemoteView
                  keys={keys}
                  localOnlyMode={localOnlyMode}
                  brainConfig={brainConfig}
                  costGuard={costGuard}
                  telegram={telegram}
                  themePreference={themePref}
                  onSaveKey={handleSaveKey}
                  onDeleteKey={handleDeleteKey}
                  onUpdateCostGuard={handleUpdateCostGuard}
                  onStartTelegramPairing={handleStartTelegramPairing}
                  onToggleTelegramScreenshots={handleToggleTelegramScreenshots}
                  onUnpairTelegramDevice={handleUnpairTelegramDevice}
                  onThemeChange={handleThemeChange}
                />
              )}
            </>
          )}
        </main>
      </div>

      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
    </div>
  );
};

export default App;
