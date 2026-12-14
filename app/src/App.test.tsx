import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App from "./App";
import { PreviewCoreAdapter } from "./lib/coreBridge";
import {
  BUILT_IN_PROVIDERS,
  LOCAL_ONLY_ZERO_CLOUD_BADGE,
  T3_UI_APPROVAL_NOTICE,
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  UPGRADE_TIP_COPY,
} from "./types/ipc";

describe("Karta Desktop UI", () => {
  it("displays the one-time non-blocking upgrade tip with exact §2.3 copy and dismisses cleanly", async () => {
    const user = userEvent.setup();
    const adapter = new PreviewCoreAdapter();
    render(<App client={adapter} initialSection="chat" />);

    const banner = await screen.findByRole("status", { name: /optional frontier model tip/i });
    expect(within(banner).getByText(UPGRADE_TIP_COPY)).toBeInTheDocument();
    expect(within(banner).getByRole("button", { name: /add api key/i })).toBeInTheDocument();

    await user.click(within(banner).getByRole("button", { name: /dismiss/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole("status", { name: /optional frontier model tip/i }),
      ).not.toBeInTheDocument();
    });
  });

  it("gates custom-licensed model downloads behind a one-time checkbox, keeps Apache-2.0 open, and bypasses gate for on-disk GGUF", async () => {
    const user = userEvent.setup();
    const adapter = new PreviewCoreAdapter();
    render(<App client={adapter} initialSection="models" />);

    // Custom-licensed LFM3-1.7B Q4_K_M: Download MUST start disabled until checkbox is checked
    const lfmDownloadBtn = await screen.findByRole("button", {
      name: /download lfm3-1\.7b \(q4_k_m\)/i,
    });
    expect(lfmDownloadBtn).toBeDisabled();

    // Inline licence badge + clickable external link present
    expect(screen.getAllByText(/LFM Open License v1\.0 \(custom\)/i).length).toBeGreaterThan(0);
    const lfmLink = screen.getAllByRole("link", { name: /read lfm open license v1\.0/i })[0];
    expect(lfmLink).toHaveAttribute("href", "https://www.liquid.ai/lfm-license");

    // Checking the one-time acceptance checkbox enables Download
    const lfmCheckbox = screen.getByRole("checkbox", {
      name: /accept the lfm open license v1\.0.*lfm3-1\.7b \(q4_k_m\)/i,
    });
    expect(lfmCheckbox).not.toBeChecked();
    await user.click(lfmCheckbox);
    await waitFor(() => {
      expect(lfmDownloadBtn).toBeEnabled();
    });

    // Apache-2.0 Gemma 4 E2B: OSI badge + clickable link, NO acceptance checkbox gate, Download immediately enabled
    expect(screen.getByText(/^Apache-2\.0 \(OSI open source\)$/i)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /read apache-2\.0 \(osi open source\)/i }),
    ).toHaveAttribute("href", "https://www.apache.org/licenses/LICENSE-2.0");
    const gemmaDownloadBtn = screen.getByRole("button", {
      name: /download gemma 4 e2b/i,
    });
    expect(gemmaDownloadBtn).toBeEnabled();
    expect(
      screen.queryByRole("checkbox", { name: /gemma 4 e2b/i }),
    ).not.toBeInTheDocument();

    // Custom-licensed Llama 3.2 3B: Download also disabled until checkbox checked
    const llamaDownloadBtn = screen.getByRole("button", {
      name: /download llama 3\.2 3b/i,
    });
    expect(llamaDownloadBtn).toBeDisabled();
    expect(
      screen.getByRole("link", { name: /read llama 3\.2 community license/i }),
    ).toHaveAttribute("href", "https://www.llama.com/llama3_2/license/");

    // User-supplied on-disk GGUF picker requires NO licence checkbox gate
    const pathInput = screen.getByLabelText(/local gguf file path/i);
    fireEvent.change(pathInput, {
      target: { value: "D:\\LocalWeights\\hindi-custom-q4.gguf" },
    });
    const loadBtn = screen.getByRole("button", { name: /load local gguf/i });
    expect(loadBtn).toBeEnabled();
    await user.click(loadBtn);

    expect(await screen.findByText(/On-disk GGUF \(no gate\)/i)).toBeInTheDocument();
    expect(screen.getByText("hindi-custom-q4.gguf")).toBeInTheDocument();
  });

  it("displays explicit T3 voice-disabled notice on T3 approval cards and handles approval & handover actions", async () => {
    const user = userEvent.setup();
    const adapter = new PreviewCoreAdapter();
    render(<App client={adapter} initialSection="approvals" />);

    expect(await screen.findByText(T3_UI_APPROVAL_NOTICE)).toBeInTheDocument();
    expect(screen.getByText(/T3 Financial \/ Identity/i)).toBeInTheDocument();
    expect(screen.getByText(/T2 Consequential/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Is page par CAPTCHA hai — PC par aap khud bharein/i),
    ).toBeInTheDocument();

    // Approve T3 action via UI button
    const approveT3Btn = screen.getByRole("button", {
      name: /approve financial payment confirmation on irctc/i,
    });
    await user.click(approveT3Btn);
    await waitFor(() => {
      expect(
        screen.queryByRole("button", {
          name: /approve financial payment confirmation on irctc/i,
        }),
      ).not.toBeInTheDocument();
    });

    // Continue CAPTCHA handover
    const continueBtn = screen.getByRole("button", { name: /^continue$/i });
    await user.click(continueBtn);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /^continue$/i })).not.toBeInTheDocument();
    });
  });

  it("shows Telegram privacy warning, generates QR pairing code, toggles screenshot replies, and lists all 7 API key providers", async () => {
    const user = userEvent.setup();
    const adapter = new PreviewCoreAdapter();
    render(<App client={adapter} initialSection="keys" />);

    // Local-only zero cloud calls badge + all 7 built-in providers
    expect(await screen.findByText(LOCAL_ONLY_ZERO_CLOUD_BADGE)).toBeInTheDocument();
    for (const provider of BUILT_IN_PROVIDERS) {
      expect(screen.getByLabelText(provider.displayName)).toHaveAttribute("type", "password");
    }

    // Prominent plain Telegram privacy notice
    expect(screen.getByText(TELEGRAM_PRIVACY_NOTICE_TEXT)).toBeInTheDocument();

    // Start Pairing displays QR code image + copyable start command
    await user.click(screen.getByRole("button", { name: /start pairing/i }));
    const qrImg = await screen.findByRole("img", { name: /telegram pairing qr code/i });
    expect(qrImg).toHaveAttribute("src", expect.stringContaining("data:image/svg+xml"));
    expect(screen.getByText(/\/start pair_krt_/i)).toBeInTheDocument();

    // Toggle Screenshot replies off and verify state updates
    const screenshotToggle = screen.getByRole("switch", { name: /screenshot replies/i });
    expect(screenshotToggle).toBeChecked();
    await user.click(screenshotToggle);
    await waitFor(() => {
      expect(screenshotToggle).not.toBeChecked();
    });

    // Unpair existing Telegram device
    await user.click(screen.getByRole("button", { name: /unpair pixel 8/i }));
    await waitFor(() => {
      expect(screen.getByText(/no telegram devices paired/i)).toBeInTheDocument();
    });
  });

  it("triggers the Emergency Stop kill switch and surfaces confirmation alert", async () => {
    const user = userEvent.setup();
    const adapter = new PreviewCoreAdapter();
    const spy = vi.spyOn(adapter, "triggerKillSwitch");

    render(<App client={adapter} initialSection="chat" />);
    const stopBtn = await screen.findByRole("button", { name: /emergency stop/i });
    await user.click(stopBtn);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/Kill Switch activated/i)).toBeInTheDocument();
  });

  it("protects Hindi/Devanagari IME users from premature Enter-to-submit during composition", async () => {
    const adapter = new PreviewCoreAdapter();
    const submitSpy = vi.spyOn(adapter, "taskSubmit");

    render(<App client={adapter} initialSection="chat" />);
    const textarea = await screen.findByLabelText(/command for karta/i);

    fireEvent.change(textarea, { target: { value: "नमस्ते" } });
    // Simulated IME confirmation Enter (keyCode 229 / isComposing) must NOT submit
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229, isComposing: true });
    expect(submitSpy).not.toHaveBeenCalled();

    // Explicit submit button works cleanly
    const sendBtn = screen.getByRole("button", { name: /send command/i });
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith("नमस्ते", "tauri");
    });
  });

  it("keeps the fast role strictly local even when a cloud provider API key is configured (§2.4)", async () => {
    const adapter = new PreviewCoreAdapter();
    await adapter.keysSet("google", "AIzaSyExampleKey123456");

    render(<App client={adapter} initialSection="models" />);

    const fastSelect = (await screen.findByLabelText(/fast role/i)) as HTMLSelectElement;
    const plannerSelect = screen.getByLabelText(/planner role/i) as HTMLSelectElement;

    const fastOptions = Array.from(fastSelect.options).map((o) => o.value);
    const plannerOptions = Array.from(plannerSelect.options).map((o) => o.value);

    expect(fastOptions.every((v) => v.startsWith("local:"))).toBe(true);
    expect(fastOptions).not.toContain("google:gemini-3.8-flash");
    expect(plannerOptions).toContain("google:gemini-3.8-flash");
  });
});
