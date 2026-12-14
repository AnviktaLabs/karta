//! Dedicated MTA COM thread Windows UI Automation (UIA) driver (§1.2, §3, §5.2).
//!
//! Architecture guarantees:
//! - Spawns ONE dedicated worker thread (`karta-uia-mta`) initialized with
//!   `CoInitializeEx(None, COINIT_MULTITHREADED)` (strictly MTA, never STA/UI thread).
//! - Instantiates `IUIAutomation` (`CUIAutomation`) inside that thread and owns all
//!   COM interface pointers exclusively on that thread.
//! - Services requests over a bounded `std::sync::mpsc::sync_channel`.
//! - Performs UIPI elevation detection (`OpenProcess` + `TokenElevation` / `ERROR_ACCESS_DENIED`).
//! - Resolves `{{vault:key}}` 100% INSIDE RUST via `karta_native_addon::vault::resolve_for_target`,
//!   enforces app binding and password-field T2 guard, registers secret + element bbox into
//!   `RedactionRegistry`, and zeroizes secret buffers immediately.
//! - Redacts every string returned by `uia.list_windows`, `uia.observe`, `uia.select`,
//!   and `uia.read_text` through `RedactionRegistry` (`karta_native_addon::redact::redact_text`).

use crate::capture::{
    capture_screenshot, utc_timestamp_iso8601, BoundingBox, CaptureRequest, RedactionRegistry,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Instant;
use zeroize::Zeroizing;

/// Default maximum elements returned by `uia.observe` (sized for Lite 1.7B context budget).
pub const DEFAULT_MAX_ELEMENTS: usize = 80;
/// Hard ceiling on elements returned by `uia.observe`.
pub const HARD_MAX_ELEMENTS: usize = 300;
/// Default max tree traversal depth.
pub const DEFAULT_MAX_DEPTH: usize = 12;
/// Hard ceiling on visited UIA nodes per observe call (prevents hangs on giant apps).
const MAX_VISITED_NODES: usize = 1500;
/// Bounded command queue depth for the dedicated MTA COM thread.
const UIA_CHANNEL_CAPACITY: usize = 64;

/// JSON-RPC error codes for UIA & Vault security refusals.
pub const RPC_ERR_VAULT_BINDING_REFUSED: i32 = -32020;
pub const RPC_ERR_VAULT_VISIBLE_FIELD_REFUSED: i32 = -32021;
pub const RPC_ERR_UIA_ACTION_FAILED: i32 = -32030;
pub const RPC_ERR_UIPI_ELEVATED: i32 = -32031;

/// Structured error returned by UIA operations.
#[derive(Debug, Clone)]
pub struct UiaError {
    pub code: i32,
    pub message: String,
    pub data: Option<serde_json::Value>,
}

impl UiaError {
    pub fn action_failed(msg: impl Into<String>) -> Self {
        Self {
            code: RPC_ERR_UIA_ACTION_FAILED,
            message: msg.into(),
            data: None,
        }
    }

    pub fn vault_refused(msg: impl Into<String>, key: &str, target: &str) -> Self {
        Self {
            code: RPC_ERR_VAULT_BINDING_REFUSED,
            message: msg.into(),
            data: Some(serde_json::json!({
                "reason": "vault_target_not_allowed",
                "key": key,
                "target": target,
            })),
        }
    }

    pub fn visible_field_refused(key: &str) -> Self {
        Self {
            code: RPC_ERR_VAULT_VISIBLE_FIELD_REFUSED,
            message: format!(
                "Refused: vault key '{key}' cannot be typed into a visible non-password field without T2 allowVisibleField approval."
            ),
            data: Some(serde_json::json!({
                "reason": "visible_non_password_field",
                "key": key,
                "requiresTier": "T2",
            })),
        }
    }

    pub fn elevated_target(process_name: &str, detail: &str) -> Self {
        Self {
            code: RPC_ERR_UIPI_ELEVATED,
            message: format!(
                "Target window ({process_name}) is running elevated (UIPI blocked): {detail}"
            ),
            data: Some(serde_json::json!({
                "elevated": true,
                "processName": process_name,
            })),
        }
    }
}

/// Top-level window metadata aligned with `DesktopWindowInfoSchema`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWindowInfo {
    pub hwnd: isize,
    pub pid: u32,
    pub process_name: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<BoundingBox>,
    pub focused: bool,
    pub elevated: bool,
}

/// Pruned UIA control metadata aligned with `DesktopElementSchema`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopElement {
    pub r#ref: String,
    pub control_type: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub automation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    pub is_password: bool,
    pub is_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<BoundingBox>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_selected: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_checked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_keyboard_focus: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub class_name: Option<String>,
}

/// Window observation aligned with `DesktopObservationSchema`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopObservation {
    pub window: DesktopWindowInfo,
    pub elements: Vec<DesktopElement>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focused_ref: Option<String>,
    pub truncated: bool,
    pub elevated: bool,
    pub untrusted: bool,
    pub redacted_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_base64: Option<String>,
    pub timestamp: String,
}

/// Action result aligned with `DesktopActionResultSchema`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopActionResult {
    pub ok: bool,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<DesktopWindowInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redacted_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elevated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

/// Selector for identifying a target window.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSelector {
    #[serde(default)]
    pub hwnd: Option<isize>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub process_name: Option<String>,
    #[serde(default)]
    pub title_contains: Option<String>,
    /// Shorthand alias matching either `processName` or `titleContains` (case-insensitive).
    #[serde(default)]
    pub app: Option<String>,
}

impl WindowSelector {
    pub fn is_empty(&self) -> bool {
        self.hwnd.is_none()
            && self.pid.is_none()
            && self.process_name.is_none()
            && self.title_contains.is_none()
            && self.app.is_none()
    }
}

/// Selector for identifying a target control inside a window.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementSelector {
    #[serde(default, alias = "ref")]
    pub element_ref: Option<String>,
    #[serde(default)]
    pub automation_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub control_type: Option<String>,
    #[serde(default)]
    pub hwnd: Option<isize>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub process_name: Option<String>,
    #[serde(default)]
    pub title_contains: Option<String>,
}

impl ElementSelector {
    pub fn window_selector(&self) -> WindowSelector {
        WindowSelector {
            hwnd: self.hwnd,
            pid: self.pid,
            process_name: self.process_name.clone(),
            title_contains: self.title_contains.clone(),
            app: None,
        }
    }

    pub fn has_element_criteria(&self) -> bool {
        self.element_ref.is_some()
            || self.automation_id.is_some()
            || self.name.is_some()
            || self.control_type.is_some()
    }
}

/// Parameters for `uia.observe`.
#[derive(Debug, Clone, Default)]
pub struct ObserveParams {
    pub window: WindowSelector,
    pub max_elements: usize,
    pub max_depth: usize,
    pub include_screenshot: bool,
}

/// Parameters for `uia.type`.
#[derive(Debug, Clone)]
pub struct TypeParams {
    pub selector: ElementSelector,
    pub text: String,
    pub allow_visible_field: bool,
    pub clear_first: bool,
    pub vault_namespace: Option<String>,
}

/// Parameters for `uia.select`.
#[derive(Debug, Clone)]
pub struct SelectParams {
    pub selector: ElementSelector,
    pub value: String,
}

/// Parameters for `uia.key`.
#[derive(Debug, Clone)]
pub struct KeyParams {
    pub combo: String,
    pub window: WindowSelector,
}

/// Template segments parsed from `uia.type` text (`{{vault:<key>}}`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TemplateSegment {
    Literal(String),
    VaultKey(String),
}

fn vault_token_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\{\{\s*vault:([a-zA-Z0-9_.-]+)\s*\}\}").expect("valid vault token regex")
    })
}

/// Parses a string into literal and `{{vault:<key>}}` segments.
pub fn parse_vault_template(input: &str) -> Vec<TemplateSegment> {
    let re = vault_token_regex();
    let mut segments = Vec::new();
    let mut last_end = 0;

    for cap in re.captures_iter(input) {
        let full = cap.get(0).unwrap();
        let key = cap.get(1).unwrap().as_str();
        if full.start() > last_end {
            segments.push(TemplateSegment::Literal(
                input[last_end..full.start()].to_string(),
            ));
        }
        segments.push(TemplateSegment::VaultKey(key.to_string()));
        last_end = full.end();
    }

    if last_end < input.len() {
        segments.push(TemplateSegment::Literal(input[last_end..].to_string()));
    }

    segments
}

/// Returns `true` if `input` contains at least one `{{vault:<key>}}` token.
pub fn contains_vault_token(input: &str) -> bool {
    vault_token_regex().is_match(input)
}

/// Key specification parsed from a combo string (e.g. `"Ctrl+Shift+S"`, `"Enter"`, `"Tab"`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedKeyCombo {
    pub modifiers: Vec<u16>,
    pub key_vk: u16,
    pub extended: bool,
}

/// Parses a key combo string into Win32 virtual key codes (`VK_*`).
pub fn parse_key_combo(combo: &str) -> Result<ParsedKeyCombo, String> {
    let trimmed = combo.trim();
    if trimmed.is_empty() {
        return Err("Key combo must not be empty".to_string());
    }

    let parts: Vec<&str> = trimmed
        .split('+')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    if parts.is_empty() {
        return Err(format!("Invalid key combo: '{combo}'"));
    }

    let mut modifiers = Vec::new();
    let mut main_part: Option<&str> = None;

    for (idx, part) in parts.iter().enumerate() {
        let is_last = idx + 1 == parts.len();
        let lower = part.to_ascii_lowercase();
        if !is_last {
            match lower.as_str() {
                "ctrl" | "control" => modifiers.push(0x11), // VK_CONTROL
                "shift" => modifiers.push(0x10),            // VK_SHIFT
                "alt" | "menu" => modifiers.push(0x12),     // VK_MENU
                "win" | "meta" | "super" | "lwin" => modifiers.push(0x5B), // VK_LWIN
                _ => {
                    return Err(format!("Unknown modifier '{part}' in key combo '{combo}'"));
                }
            }
        } else {
            main_part = Some(part);
        }
    }

    let key_str = main_part.ok_or_else(|| format!("Missing primary key in '{combo}'"))?;
    let (key_vk, extended) = map_key_name_to_vk(key_str)?;

    Ok(ParsedKeyCombo {
        modifiers,
        key_vk,
        extended,
    })
}

fn map_key_name_to_vk(key: &str) -> Result<(u16, bool), String> {
    let lower = key.to_ascii_lowercase();
    let mapped = match lower.as_str() {
        "enter" | "return" => (0x0D, false),
        "tab" => (0x09, false),
        "escape" | "esc" => (0x1B, false),
        "space" | "spacebar" => (0x20, false),
        "backspace" | "bksp" => (0x08, false),
        "delete" | "del" => (0x2E, true),
        "insert" | "ins" => (0x2D, true),
        "home" => (0x24, true),
        "end" => (0x23, true),
        "pageup" | "pgup" => (0x21, true),
        "pagedown" | "pgdn" => (0x22, true),
        "up" | "arrowup" => (0x26, true),
        "down" | "arrowdown" => (0x28, true),
        "left" | "arrowleft" => (0x25, true),
        "right" | "arrowright" => (0x27, true),
        "ctrl" | "control" => (0x11, false),
        "shift" => (0x10, false),
        "alt" | "menu" => (0x12, false),
        "win" | "meta" | "lwin" => (0x5B, true),
        "f1" => (0x70, false),
        "f2" => (0x71, false),
        "f3" => (0x72, false),
        "f4" => (0x73, false),
        "f5" => (0x74, false),
        "f6" => (0x75, false),
        "f7" => (0x76, false),
        "f8" => (0x77, false),
        "f9" => (0x78, false),
        "f10" => (0x79, false),
        "f11" => (0x7A, false),
        "f12" => (0x7B, false),
        "plus" => (0xBB, false),
        "minus" => (0xBD, false),
        _ => {
            let chars: Vec<char> = key.chars().collect();
            if chars.len() != 1 {
                return Err(format!("Unsupported key name '{key}'"));
            }
            let ch = chars[0];
            if ch.is_ascii_alphabetic() {
                (ch.to_ascii_uppercase() as u16, false)
            } else if ch.is_ascii_digit() {
                (ch as u16, false)
            } else {
                match ch {
                    '.' => (0xBE, false),
                    ',' => (0xBC, false),
                    '/' => (0xBF, false),
                    ';' => (0xBA, false),
                    '-' => (0xBD, false),
                    '=' => (0xBB, false),
                    '[' => (0xDB, false),
                    ']' => (0xDD, false),
                    '\\' => (0xDC, false),
                    '\'' => (0xDE, false),
                    '`' => (0xC0, false),
                    _ => return Err(format!("Unsupported key character '{key}'")),
                }
            }
        }
    };
    Ok(mapped)
}

enum UiaCommand {
    ListWindows {
        include_untitled: bool,
        reply: SyncSender<Result<Vec<DesktopWindowInfo>, UiaError>>,
    },
    FocusWindow {
        selector: WindowSelector,
        reply: SyncSender<Result<DesktopActionResult, UiaError>>,
    },
    ResolveWindowHwnd {
        selector: WindowSelector,
        reply: SyncSender<Result<DesktopWindowInfo, UiaError>>,
    },
    Observe {
        params: ObserveParams,
        reply: SyncSender<Result<DesktopObservation, UiaError>>,
    },
    Click {
        selector: ElementSelector,
        reply: SyncSender<Result<DesktopActionResult, UiaError>>,
    },
    Type {
        params: TypeParams,
        reply: SyncSender<Result<DesktopActionResult, UiaError>>,
    },
    Select {
        params: SelectParams,
        reply: SyncSender<Result<DesktopActionResult, UiaError>>,
    },
    Key {
        params: KeyParams,
        reply: SyncSender<Result<DesktopActionResult, UiaError>>,
    },
    ReadText {
        selector: ElementSelector,
        reply: SyncSender<Result<DesktopActionResult, UiaError>>,
    },
    Shutdown,
}

/// Client handle to the dedicated MTA COM UIA worker thread (`karta-uia-mta`).
pub struct UiaWorkerHandle {
    tx: SyncSender<UiaCommand>,
    mta_initialized: bool,
    thread: Option<JoinHandle<()>>,
}

impl UiaWorkerHandle {
    /// Spawns the dedicated `karta-uia-mta` COM thread and waits until `CoInitializeEx(MTA)`
    /// and `CUIAutomation` creation have completed.
    pub fn spawn(
        default_vault_namespace: String,
        redaction: Arc<RedactionRegistry>,
    ) -> Result<Self, String> {
        let (tx, rx) = mpsc::sync_channel::<UiaCommand>(UIA_CHANNEL_CAPACITY);
        let (init_tx, init_rx) = mpsc::sync_channel::<Result<bool, String>>(1);

        let handle = thread::Builder::new()
            .name("karta-uia-mta".to_string())
            .spawn(move || {
                #[cfg(windows)]
                win32_uia::run_mta_worker(rx, init_tx, default_vault_namespace, redaction);

                #[cfg(not(windows))]
                {
                    let _ = (rx, default_vault_namespace, redaction);
                    let _ = init_tx.send(Err("UIA requires Windows".to_string()));
                }
            })
            .map_err(|e| format!("Failed to spawn karta-uia-mta thread: {e}"))?;

        let mta_initialized = init_rx
            .recv()
            .map_err(|e| format!("UIA worker terminated during startup: {e}"))??;

        Ok(Self {
            tx,
            mta_initialized,
            thread: Some(handle),
        })
    }

    pub fn is_mta_initialized(&self) -> bool {
        self.mta_initialized
    }

    pub fn list_windows(&self, include_untitled: bool) -> Result<Vec<DesktopWindowInfo>, UiaError> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.send_cmd(UiaCommand::ListWindows {
            include_untitled,
            reply,
        })?;
        self.recv_reply(rx)
    }

    pub fn focus_window(&self, selector: WindowSelector) -> Result<DesktopActionResult, UiaError> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.send_cmd(UiaCommand::FocusWindow { selector, reply })?;
        self.recv_reply(rx)
    }

    pub fn resolve_window(&self, selector: WindowSelector) -> Result<DesktopWindowInfo, UiaError> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.send_cmd(UiaCommand::ResolveWindowHwnd { selector, reply })?;
        self.recv_reply(rx)
    }

    pub fn observe(&self, params: ObserveParams) -> Result<DesktopObservation, UiaError> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.send_cmd(UiaCommand::Observe { params, reply })?;
        self.recv_reply(rx)
    }

    pub fn click(&self, selector: ElementSelector) -> Result<DesktopActionResult, UiaError> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.send_cmd(UiaCommand::Click { selector, reply })?;
        self.recv_reply(rx)
    }

    pub fn type_text(&self, params: TypeParams) -> Result<DesktopActionResult, UiaError> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.send_cmd(UiaCommand::Type { params, reply })?;
        self.recv_reply(rx)
    }

    pub fn select(&self, params: SelectParams) -> Result<DesktopActionResult, UiaError> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.send_cmd(UiaCommand::Select { params, reply })?;
        self.recv_reply(rx)
    }

    pub fn key(&self, params: KeyParams) -> Result<DesktopActionResult, UiaError> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.send_cmd(UiaCommand::Key { params, reply })?;
        self.recv_reply(rx)
    }

    pub fn read_text(&self, selector: ElementSelector) -> Result<DesktopActionResult, UiaError> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.send_cmd(UiaCommand::ReadText { selector, reply })?;
        self.recv_reply(rx)
    }

    pub fn shutdown(&mut self) {
        let _ = self.tx.send(UiaCommand::Shutdown);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }

    fn send_cmd(&self, cmd: UiaCommand) -> Result<(), UiaError> {
        self.tx
            .send(cmd)
            .map_err(|_| UiaError::action_failed("UIA MTA worker channel closed"))
    }

    fn recv_reply<T>(&self, rx: mpsc::Receiver<Result<T, UiaError>>) -> Result<T, UiaError> {
        rx.recv()
            .map_err(|_| UiaError::action_failed("UIA MTA worker did not reply"))?
    }
}

impl Drop for UiaWorkerHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(windows)]
mod win32_uia {
    use super::*;
    use std::ffi::c_void;
    use std::path::Path;
    use std::time::Duration;
    use windows::core::{BSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, BOOL, ERROR_ACCESS_DENIED, HANDLE, HWND, LPARAM, RECT, WPARAM,
    };
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::{
        AttachThreadInput, GetCurrentThreadId, OpenProcess, OpenProcessToken,
        QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationExpandCollapsePattern,
        IUIAutomationInvokePattern, IUIAutomationScrollItemPattern,
        IUIAutomationSelectionItemPattern, IUIAutomationSelectionPattern,
        IUIAutomationTextPattern, IUIAutomationTogglePattern, IUIAutomationTreeWalker,
        IUIAutomationValuePattern, ToggleState_On, UIA_ButtonControlTypeId,
        UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_DataItemControlTypeId,
        UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_ExpandCollapsePatternId,
        UIA_HyperlinkControlTypeId, UIA_InvokePatternId, UIA_ListControlTypeId,
        UIA_ListItemControlTypeId, UIA_MenuItemControlTypeId, UIA_PaneControlTypeId,
        UIA_RadioButtonControlTypeId, UIA_ScrollBarControlTypeId, UIA_ScrollItemPatternId,
        UIA_SelectionItemPatternId, UIA_SelectionPatternId, UIA_SliderControlTypeId,
        UIA_TabItemControlTypeId, UIA_TextControlTypeId, UIA_TextPatternId,
        UIA_TitleBarControlTypeId, UIA_TogglePatternId, UIA_TreeItemControlTypeId,
        UIA_ValuePatternId, UIA_WindowControlTypeId,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
        KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE,
        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK,
        MOUSEINPUT, VIRTUAL_KEY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, BringWindowToTop, EnumWindows, GetForegroundWindow,
        GetSystemMetrics, GetWindowLongW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, SendMessageW,
        SetForegroundWindow, ShowWindow, ASFW_ANY, GWL_EXSTYLE, GWL_STYLE, SM_CXVIRTUALSCREEN,
        SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE, SW_SHOW,
        WS_EX_TOOLWINDOW,
    };

    const ES_PASSWORD: i32 = 0x0020;
    const EM_GETPASSWORDCHAR: u32 = 0x00D2;
    const CB_FINDSTRINGEXACT: u32 = 0x0158;
    const CB_FINDSTRING: u32 = 0x014C;
    const CB_SETCURSEL: u32 = 0x014E;
    const WM_COMMAND: u32 = 0x0111;
    const CBN_SELCHANGE: usize = 1;

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    struct CachedElement {
        element: IUIAutomationElement,
        control_type: String,
        name: String,
        automation_id: Option<String>,
        is_password: bool,
        bounds: Option<BoundingBox>,
        hwnd: isize,
        process_name: String,
        elevated: bool,
    }

    struct ObservedRawMeta {
        name: String,
        auto_id: String,
        class_name: String,
        bounds: Option<BoundingBox>,
    }

    struct ObserveAcc {
        elements: Vec<DesktopElement>,
        cache: HashMap<String, CachedElement>,
        focused_ref: Option<String>,
        truncated: bool,
        total_redacted: usize,
    }

    impl ObserveAcc {
        fn new(max_elements: usize) -> Self {
            Self {
                elements: Vec::with_capacity(max_elements),
                cache: HashMap::new(),
                focused_ref: None,
                truncated: false,
                total_redacted: 0,
            }
        }
    }

    struct MtaUiaState {
        automation: IUIAutomation,
        walker: IUIAutomationTreeWalker,
        default_vault_namespace: String,
        redaction: Arc<RedactionRegistry>,
        /// Per-window deterministic `@u1..@uN` ref cache owned on the MTA COM thread.
        ref_cache: HashMap<isize, HashMap<String, CachedElement>>,
        last_observed_hwnd: Option<isize>,
    }

    fn com_mta_lifecycle_lock() -> &'static std::sync::Mutex<()> {
        static LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| std::sync::Mutex::new(()))
    }

    pub fn run_mta_worker(
        rx: mpsc::Receiver<UiaCommand>,
        init_tx: SyncSender<Result<bool, String>>,
        default_vault_namespace: String,
        redaction: Arc<RedactionRegistry>,
    ) {
        // Serialize MTA init/CUIAutomation creation against concurrent CoUninitialize in tests.
        let (automation, walker) = {
            let _lock = com_mta_lifecycle_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());

            // Strictly initialize COM in Multi-Threaded Apartment (MTA).
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr.is_err() {
                let _ = init_tx.send(Err(format!(
                    "CoInitializeEx(COINIT_MULTITHREADED) failed: {hr}"
                )));
                return;
            }

            let automation: IUIAutomation =
                match unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) } {
                    Ok(a) => a,
                    Err(e) => {
                        unsafe { CoUninitialize() };
                        let _ = init_tx.send(Err(format!(
                            "CoCreateInstance(CUIAutomation) failed: {e}"
                        )));
                        return;
                    }
                };

            let walker = match unsafe { automation.ControlViewWalker() } {
                Ok(w) => w,
                Err(e) => {
                    drop(automation);
                    unsafe { CoUninitialize() };
                    let _ = init_tx.send(Err(format!("ControlViewWalker failed: {e}")));
                    return;
                }
            };

            (automation, walker)
        };

        let _ = init_tx.send(Ok(true));

        let mut state = MtaUiaState {
            automation,
            walker,
            default_vault_namespace,
            redaction,
            ref_cache: HashMap::new(),
            last_observed_hwnd: None,
        };

        while let Ok(cmd) = rx.recv() {
            match cmd {
                UiaCommand::ListWindows {
                    include_untitled,
                    reply,
                } => {
                    let _ = reply.send(state.list_windows(include_untitled));
                }
                UiaCommand::FocusWindow { selector, reply } => {
                    let _ = reply.send(state.focus_window(&selector));
                }
                UiaCommand::ResolveWindowHwnd { selector, reply } => {
                    let _ = reply.send(state.resolve_window_info(&selector));
                }
                UiaCommand::Observe { params, reply } => {
                    let _ = reply.send(state.observe(&params));
                }
                UiaCommand::Click { selector, reply } => {
                    let _ = reply.send(state.click(&selector));
                }
                UiaCommand::Type { params, reply } => {
                    let _ = reply.send(state.type_text(&params));
                }
                UiaCommand::Select { params, reply } => {
                    let _ = reply.send(state.select(&params));
                }
                UiaCommand::Key { params, reply } => {
                    let _ = reply.send(state.key(&params));
                }
                UiaCommand::ReadText { selector, reply } => {
                    let _ = reply.send(state.read_text(&selector));
                }
                UiaCommand::Shutdown => break,
            }
        }

        // Explicitly drop all COM objects before calling CoUninitialize under the lifecycle lock.
        let _lock = com_mta_lifecycle_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        state.ref_cache.clear();
        drop(state);
        unsafe {
            CoUninitialize();
        }
    }

    impl MtaUiaState {
        fn list_windows(&self, include_untitled: bool) -> Result<Vec<DesktopWindowInfo>, UiaError> {
            let fg = unsafe { GetForegroundWindow() };
            let mut hwnds: Vec<HWND> = Vec::new();

            unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
                let list = &mut *(lparam.0 as *mut Vec<HWND>);
                if IsWindowVisible(hwnd).as_bool() {
                    list.push(hwnd);
                }
                BOOL(1)
            }

            let _ = unsafe {
                EnumWindows(Some(enum_proc), LPARAM(&mut hwnds as *mut Vec<HWND> as isize))
            };

            let mut out = Vec::new();
            for hwnd in hwnds {
                if is_window_cloaked(hwnd) {
                    continue;
                }
                let raw_title = get_window_title(hwnd);
                let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
                if raw_title.trim().is_empty()
                    && (!include_untitled || (ex_style & WS_EX_TOOLWINDOW.0) != 0)
                {
                    continue;
                }
                if let Some(info) = self.build_window_info(hwnd, fg) {
                    out.push(info);
                }
            }
            Ok(out)
        }

        fn build_window_info(&self, hwnd: HWND, fg: HWND) -> Option<DesktopWindowInfo> {
            if hwnd.0.is_null() || unsafe { !IsWindow(hwnd).as_bool() } {
                return None;
            }
            let mut pid: u32 = 0;
            unsafe {
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
            }
            let (process_name, elevated) = query_process_info_and_elevation(pid);
            let raw_title = get_window_title(hwnd);
            let (title, _) = self.redaction.redact_text(&raw_title);
            let bounds = get_window_bounds(hwnd);

            Some(DesktopWindowInfo {
                hwnd: hwnd.0 as isize,
                pid,
                process_name,
                title,
                bounds,
                focused: hwnd == fg,
                elevated,
            })
        }

        fn resolve_window_info(
            &self,
            selector: &WindowSelector,
        ) -> Result<DesktopWindowInfo, UiaError> {
            let fg = unsafe { GetForegroundWindow() };

            if let Some(raw_hwnd) = selector.hwnd {
                let hwnd = HWND(raw_hwnd as *mut c_void);
                return self.build_window_info(hwnd, fg).ok_or_else(|| {
                    UiaError::action_failed(format!("Window hwnd={raw_hwnd} not found or closed"))
                });
            }

            if selector.is_empty() {
                if let Some(info) = self.build_window_info(fg, fg) {
                    return Ok(info);
                }
                if let Some(last_h) = self.last_observed_hwnd {
                    if let Some(info) =
                        self.build_window_info(HWND(last_h as *mut c_void), fg)
                    {
                        return Ok(info);
                    }
                }
                return Err(UiaError::action_failed(
                    "No active foreground window available",
                ));
            }

            let windows = self.list_windows(false)?;
            let found = windows
                .into_iter()
                .find(|w| window_matches_selector(w, selector));

            found.ok_or_else(|| {
                UiaError::action_failed(format!(
                    "No visible window matched selector (pid={:?}, processName={:?}, titleContains={:?}, app={:?})",
                    selector.pid, selector.process_name, selector.title_contains, selector.app
                ))
            })
        }

        fn focus_window_hwnd(&self, hwnd: HWND) -> Result<(), UiaError> {
            unsafe {
                if IsIconic(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                } else if !IsWindowVisible(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_SHOW);
                }

                let _ = AllowSetForegroundWindow(ASFW_ANY);
                let _ = BringWindowToTop(hwnd);
                let _ = SetForegroundWindow(hwnd);

                if GetForegroundWindow() != hwnd {
                    attach_and_focus_foreground(hwnd);
                }
            }
            thread::sleep(Duration::from_millis(40));
            Ok(())
        }

        fn focus_window(&self, selector: &WindowSelector) -> Result<DesktopActionResult, UiaError> {
            let started = Instant::now();
            let win = self.resolve_window_info(selector)?;
            let hwnd = HWND(win.hwnd as *mut c_void);
            self.focus_window_hwnd(hwnd)?;

            let fg = unsafe { GetForegroundWindow() };
            let updated = self.build_window_info(hwnd, fg).unwrap_or(win);

            Ok(DesktopActionResult {
                ok: true,
                action: "focus_window".to_string(),
                elevated: Some(updated.elevated),
                window: Some(updated),
                target_ref: None,
                method_used: Some("set_foreground_window".to_string()),
                text: None,
                value: None,
                redacted_count: None,
                locked: Some(false),
                error: None,
                error_code: None,
                duration_ms: Some(started.elapsed().as_millis() as u64),
            })
        }

        fn observe(&mut self, params: &ObserveParams) -> Result<DesktopObservation, UiaError> {
            let win = self.resolve_window_info(&params.window)?;
            let hwnd = HWND(win.hwnd as *mut c_void);
            let max_elements = params
                .max_elements
                .clamp(1, HARD_MAX_ELEMENTS);
            let max_depth = params.max_depth.clamp(1, 20);

            let root = unsafe { self.automation.ElementFromHandle(hwnd) }.map_err(|e| {
                if win.elevated {
                    UiaError::elevated_target(&win.process_name, &e.to_string())
                } else {
                    UiaError::action_failed(format!("ElementFromHandle failed: {e}"))
                }
            })?;

            let mut observe_acc = ObserveAcc::new(max_elements);
            let mut visited = 0usize;

            // Count any redactions already applied to the window title.
            let raw_title = get_window_title(hwnd);
            let (_, title_redactions) = self.redaction.redact_text(&raw_title);
            observe_acc.total_redacted += title_redactions;

            // Stack-based DFS pre-order traversal starting from root's children.
            let mut stack: Vec<(IUIAutomationElement, usize)> = Vec::new();
            push_children_reversed(&self.walker, &root, 1, &mut stack);

            while let Some((elem, depth)) = stack.pop() {
                if visited >= MAX_VISITED_NODES {
                    observe_acc.truncated = true;
                    break;
                }
                visited += 1;

                let ctrl_type_id = unsafe { elem.CurrentControlType() }.unwrap_or_default();

                // Skip OS window title bar chrome (Minimize/Maximize/Close) & scrollbars.
                if ctrl_type_id == UIA_TitleBarControlTypeId
                    || ctrl_type_id == UIA_ScrollBarControlTypeId
                {
                    continue;
                }

                let (include_node, control_type_name) = classify_control_type(ctrl_type_id);
                let raw_name = bstr_to_string(unsafe { elem.CurrentName() }.ok());
                let raw_auto_id = bstr_to_string(unsafe { elem.CurrentAutomationId() }.ok());
                let raw_class = bstr_to_string(unsafe { elem.CurrentClassName() }.ok());
                let is_offscreen = unsafe { elem.CurrentIsOffscreen() }
                    .map(|b| b.as_bool())
                    .unwrap_or(false);
                let bounds = read_element_bounds(&elem);

                let should_collect = include_node
                    && !(control_type_name == "Pane" && raw_name.trim().is_empty() && raw_auto_id.trim().is_empty())
                    && !(is_offscreen && control_type_name != "ListItem")
                    && bounds.map(|b| !b.is_empty()).unwrap_or(true);

                if should_collect {
                    if observe_acc.elements.len() >= max_elements {
                        observe_acc.truncated = true;
                    } else {
                        self.collect_observed_element(
                            &elem,
                            &win,
                            control_type_name,
                            ObservedRawMeta {
                                name: raw_name,
                                auto_id: raw_auto_id,
                                class_name: raw_class,
                                bounds,
                            },
                            &mut observe_acc,
                        );
                    }
                }

                if depth < max_depth
                    && (!observe_acc.truncated || observe_acc.elements.len() < max_elements)
                {
                    push_children_reversed(&self.walker, &elem, depth + 1, &mut stack);
                }
            }

            self.ref_cache.insert(win.hwnd, observe_acc.cache);
            self.last_observed_hwnd = Some(win.hwnd);

            let screenshot_base64 = if params.include_screenshot {
                let cap_req = CaptureRequest {
                    hwnd: Some(win.hwnd),
                    desktop: false,
                    extra_redact_boxes: Vec::new(),
                    coordinate_space_screen: false,
                    output_path: None,
                    include_base64: true,
                };
                match capture_screenshot(&cap_req, &self.redaction) {
                    Ok(shot) => Some(shot.png_base64),
                    Err(e) => {
                        eprintln!("karta-native-host: observe screenshot skipped: {e}");
                        None
                    }
                }
            } else {
                None
            };

            Ok(DesktopObservation {
                elevated: win.elevated,
                window: win,
                elements: observe_acc.elements,
                focused_ref: observe_acc.focused_ref,
                truncated: observe_acc.truncated,
                untrusted: true,
                redacted_count: observe_acc.total_redacted,
                screenshot_base64,
                timestamp: utc_timestamp_iso8601(),
            })
        }

        fn collect_observed_element(
            &self,
            elem: &IUIAutomationElement,
            win: &DesktopWindowInfo,
            control_type_name: &str,
            raw: ObservedRawMeta,
            acc: &mut ObserveAcc,
        ) {
            let ref_id = format!("@u{}", acc.elements.len() + 1);
            let is_password = detect_is_password(elem, control_type_name);
            let is_enabled = unsafe { elem.CurrentIsEnabled() }
                .map(|b| b.as_bool())
                .unwrap_or(true);
            let has_focus = unsafe { elem.CurrentHasKeyboardFocus() }
                .map(|b| b.as_bool())
                .unwrap_or(false);

            let (redacted_name, n_red) = self.redaction.redact_text(&raw.name);
            acc.total_redacted += n_red;

            let automation_id = if raw.auto_id.is_empty() {
                None
            } else {
                let (red_id, id_red) = self.redaction.redact_text(&raw.auto_id);
                acc.total_redacted += id_red;
                Some(red_id)
            };

            let (value, is_checked, is_selected) = if is_password {
                // §5.2: NEVER read or expose password control values!
                (Some("[password]".to_string()), None, None)
            } else {
                let (raw_val, checked, selected) =
                    read_element_value_and_state(elem, control_type_name);
                let redacted_val = raw_val.map(|v| {
                    let (rv, v_red) = self.redaction.redact_text(&v);
                    acc.total_redacted += v_red;
                    rv
                });
                (redacted_val, checked, selected)
            };

            if has_focus {
                acc.focused_ref = Some(ref_id.clone());
            }

            acc.cache.insert(
                ref_id.clone(),
                CachedElement {
                    element: elem.clone(),
                    control_type: control_type_name.to_string(),
                    name: redacted_name.clone(),
                    automation_id: automation_id.clone(),
                    is_password,
                    bounds: raw.bounds,
                    hwnd: win.hwnd,
                    process_name: win.process_name.clone(),
                    elevated: win.elevated,
                },
            );

            acc.elements.push(DesktopElement {
                r#ref: ref_id,
                control_type: control_type_name.to_string(),
                name: redacted_name,
                automation_id,
                value,
                is_password,
                is_enabled,
                bounds: raw.bounds,
                is_selected,
                is_checked,
                has_keyboard_focus: Some(has_focus),
                class_name: (!raw.class_name.is_empty()).then_some(raw.class_name),
            });
        }

        fn resolve_element(
            &mut self,
            selector: &ElementSelector,
        ) -> Result<(IUIAutomationElement, DesktopWindowInfo, Option<String>, bool, Option<BoundingBox>), UiaError> {
            // Direct `@uN` ref lookup from cache.
            if let Some(ref ref_id) = selector.element_ref {
                return self.resolve_cached_ref(selector.hwnd, ref_id);
            }

            // Live search by automationId / name / controlType.
            self.search_element_in_window(selector)
        }

        fn resolve_cached_ref(
            &self,
            hwnd_hint: Option<isize>,
            ref_id: &str,
        ) -> Result<(IUIAutomationElement, DesktopWindowInfo, Option<String>, bool, Option<BoundingBox>), UiaError> {
            let Some(cached) = self.find_cached_ref(hwnd_hint, ref_id) else {
                return Err(UiaError::action_failed(format!(
                    "Element ref '{ref_id}' not found in cache; call uia.observe first"
                )));
            };

            let elem = cached.element.clone();
            let is_alive = unsafe { elem.CurrentControlType() }.is_ok();
            let win_hwnd = HWND(cached.hwnd as *mut c_void);
            let fg = unsafe { GetForegroundWindow() };
            let win_info = self
                .build_window_info(win_hwnd, fg)
                .unwrap_or(DesktopWindowInfo {
                    hwnd: cached.hwnd,
                    pid: 0,
                    process_name: cached.process_name.clone(),
                    title: String::new(),
                    bounds: None,
                    focused: false,
                    elevated: cached.elevated,
                });

            if is_alive {
                let live_bounds = read_element_bounds(&elem).or(cached.bounds);
                let is_pw = cached.is_password || detect_is_password(&elem, &cached.control_type);
                return Ok((elem, win_info, Some(ref_id.to_string()), is_pw, live_bounds));
            }

            // Stale COM element: attempt to re-locate inside the same window.
            let re_selector = ElementSelector {
                element_ref: None,
                automation_id: cached.automation_id.clone(),
                name: (!cached.name.is_empty()).then(|| cached.name.clone()),
                control_type: Some(cached.control_type.clone()),
                hwnd: Some(cached.hwnd),
                pid: None,
                process_name: None,
                title_contains: None,
            };
            if re_selector.has_element_criteria() {
                if let Ok((re_elem, re_win, _, re_pw, re_bounds)) =
                    self.search_element_in_window(&re_selector)
                {
                    return Ok((re_elem, re_win, Some(ref_id.to_string()), re_pw, re_bounds));
                }
            }

            Err(UiaError::action_failed(format!(
                "Element ref '{ref_id}' not found in cache; call uia.observe first"
            )))
        }

        fn find_cached_ref(
            &self,
            hwnd_hint: Option<isize>,
            ref_id: &str,
        ) -> Option<&CachedElement> {
            if let Some(entry) = hwnd_hint
                .and_then(|h| self.ref_cache.get(&h))
                .and_then(|map| map.get(ref_id))
            {
                return Some(entry);
            }
            if let Some(entry) = self
                .last_observed_hwnd
                .and_then(|h| self.ref_cache.get(&h))
                .and_then(|map| map.get(ref_id))
            {
                return Some(entry);
            }
            self.ref_cache.values().find_map(|map| map.get(ref_id))
        }

        fn search_element_in_window(
            &self,
            selector: &ElementSelector,
        ) -> Result<(IUIAutomationElement, DesktopWindowInfo, Option<String>, bool, Option<BoundingBox>), UiaError> {
            let win = self.resolve_window_info(&selector.window_selector())?;
            let hwnd = HWND(win.hwnd as *mut c_void);
            let root = unsafe { self.automation.ElementFromHandle(hwnd) }.map_err(|e| {
                if win.elevated {
                    UiaError::elevated_target(&win.process_name, &e.to_string())
                } else {
                    UiaError::action_failed(format!("ElementFromHandle failed: {e}"))
                }
            })?;

            let mut stack: Vec<(IUIAutomationElement, usize)> = Vec::new();
            push_children_reversed(&self.walker, &root, 1, &mut stack);

            let want_auto = selector.automation_id.as_deref().map(str::to_ascii_lowercase);
            let want_name = selector.name.as_deref().map(str::to_ascii_lowercase);
            let want_type = selector.control_type.as_deref().map(str::to_ascii_lowercase);

            let mut partial_match: Option<(IUIAutomationElement, bool, Option<BoundingBox>)> = None;
            let mut visited = 0usize;

            while let Some((elem, depth)) = stack.pop() {
                if visited >= MAX_VISITED_NODES {
                    break;
                }
                visited += 1;

                let ctrl_type_id = unsafe { elem.CurrentControlType() }.unwrap_or_default();
                if ctrl_type_id == UIA_TitleBarControlTypeId
                    || ctrl_type_id == UIA_ScrollBarControlTypeId
                {
                    continue;
                }
                let (_, ctrl_name) = classify_control_type(ctrl_type_id);
                let name = bstr_to_string(unsafe { elem.CurrentName() }.ok());
                let auto_id = bstr_to_string(unsafe { elem.CurrentAutomationId() }.ok());

                let type_ok = want_type
                    .as_ref()
                    .map(|wt| ctrl_name.to_ascii_lowercase() == *wt)
                    .unwrap_or(true);

                let auto_ok = want_auto
                    .as_ref()
                    .map(|wa| auto_id.to_ascii_lowercase() == *wa)
                    .unwrap_or(true);

                let name_exact = want_name
                    .as_ref()
                    .map(|wn| name.to_ascii_lowercase() == *wn)
                    .unwrap_or(true);

                let name_contains = want_name
                    .as_ref()
                    .map(|wn| name.to_ascii_lowercase().contains(wn.as_str()))
                    .unwrap_or(true);

                if type_ok && auto_ok && name_exact {
                    let is_pw = detect_is_password(&elem, ctrl_name);
                    let bounds = read_element_bounds(&elem);
                    return Ok((elem, win, None, is_pw, bounds));
                }

                if partial_match.is_none() && type_ok && auto_ok && name_contains {
                    let is_pw = detect_is_password(&elem, ctrl_name);
                    let bounds = read_element_bounds(&elem);
                    partial_match = Some((elem.clone(), is_pw, bounds));
                }

                if depth < DEFAULT_MAX_DEPTH {
                    push_children_reversed(&self.walker, &elem, depth + 1, &mut stack);
                }
            }

            if let Some((elem, is_pw, bounds)) = partial_match {
                return Ok((elem, win, None, is_pw, bounds));
            }

            Err(UiaError::action_failed(format!(
                "Element not found in window '{}' (automationId={:?}, name={:?}, controlType={:?})",
                win.title, selector.automation_id, selector.name, selector.control_type
            )))
        }

        fn click(&mut self, selector: &ElementSelector) -> Result<DesktopActionResult, UiaError> {
            let started = Instant::now();
            let (elem, win, target_ref, _, bounds) = self.resolve_element(selector)?;
            let ctrl_type_id = unsafe { elem.CurrentControlType() }.unwrap_or_default();
            let (_, ctrl_name) = classify_control_type(ctrl_type_id);

            let method_used = match try_pattern_click(&elem, ctrl_name) {
                Some(method) => method,
                None => {
                    let live_bounds = read_element_bounds(&elem).or(bounds).ok_or_else(|| {
                        if win.elevated {
                            UiaError::elevated_target(
                                &win.process_name,
                                "no UIA pattern succeeded and element has no bounding box",
                            )
                        } else {
                            UiaError::action_failed(
                                "Element does not support Invoke/Toggle/Select and has no bounding box",
                            )
                        }
                    })?;

                    self.focus_window_hwnd(HWND(win.hwnd as *mut c_void))?;
                    let _ = unsafe { elem.SetFocus() };
                    let (cx, cy) = live_bounds.center();
                    send_mouse_click(cx, cy).map_err(|e| {
                        if win.elevated {
                            UiaError::elevated_target(&win.process_name, &e)
                        } else {
                            UiaError::action_failed(e)
                        }
                    })?;
                    "send_input_mouse"
                }
            };

            Ok(DesktopActionResult {
                ok: true,
                action: "click".to_string(),
                elevated: Some(win.elevated),
                window: Some(win),
                target_ref,
                method_used: Some(method_used.to_string()),
                text: None,
                value: None,
                redacted_count: None,
                locked: Some(false),
                error: None,
                error_code: None,
                duration_ms: Some(started.elapsed().as_millis() as u64),
            })
        }

        fn resolve_vault_text_for_type(
            &self,
            elem: &IUIAutomationElement,
            win: &DesktopWindowInfo,
            params: &TypeParams,
            is_password: bool,
            bounds: Option<BoundingBox>,
            segments: &[TemplateSegment],
        ) -> Result<(Zeroizing<String>, usize), UiaError> {
            // §5.2 visible-field guard: refuse typing vault secret into non-password field
            // unless explicit T2 approval (`allowVisibleField: true`) was granted.
            if !is_password && !params.allow_visible_field {
                let first_key = segments
                    .iter()
                    .find_map(|s| match s {
                        TemplateSegment::VaultKey(k) => Some(k.as_str()),
                        _ => None,
                    })
                    .unwrap_or("secret");
                return Err(UiaError::visible_field_refused(first_key));
            }

            let namespace = params
                .vault_namespace
                .as_deref()
                .unwrap_or(&self.default_vault_namespace);
            let app_target = format!("app:{}", win.process_name.to_ascii_lowercase());

            // Resolve EVERY {{vault:key}} 100% INSIDE RUST before typing a single char!
            let mut text_to_type = Zeroizing::new(String::new());
            let mut used_vault_keys: Vec<String> = Vec::new();
            let mut resolved_pairs: Vec<(String, Zeroizing<String>)> = Vec::new();
            for seg in segments {
                match seg {
                    TemplateSegment::Literal(lit) => text_to_type.push_str(lit),
                    TemplateSegment::VaultKey(key) => {
                        let resolved = match karta_native_addon::vault::resolve_for_target(
                            Some(namespace),
                            key,
                            &app_target,
                        ) {
                            karta_native_addon::vault::VaultResolutionOutcome::Allowed(sec) => sec,
                            karta_native_addon::vault::VaultResolutionOutcome::Denied {
                                error,
                                ..
                            } => {
                                return Err(UiaError::vault_refused(
                                    format!(
                                        "Vault key '{key}' refused for target '{app_target}': {error}"
                                    ),
                                    key,
                                    &app_target,
                                ));
                            }
                        };
                        text_to_type.push_str(&resolved.value);
                        resolved_pairs.push((key.clone(), resolved.value));
                        if !used_vault_keys.contains(key) {
                            used_vault_keys.push(key.clone());
                        }
                    }
                }
            }

            // Register active secrets & element bounding box BEFORE typing so no race
            // window exists for observe() or capture.screenshot().
            let win_origin = get_window_bounds(HWND(win.hwnd as *mut c_void))
                .map(|b| (b.x, b.y))
                .or_else(|| win.bounds.map(|b| (b.x, b.y)))
                .unwrap_or((0, 0));
            let elem_bounds = read_element_bounds(elem).or(bounds);

            for (key, secret_z) in resolved_pairs {
                self.redaction.register_secret(key.clone(), secret_z);
                if let Some(eb) = elem_bounds {
                    self.redaction.register_secret_bbox(
                        win.hwnd,
                        eb,
                        win_origin,
                        format!("vault:{key}"),
                    );
                }
            }

            Ok((text_to_type, used_vault_keys.len()))
        }

        fn type_text(&mut self, params: &TypeParams) -> Result<DesktopActionResult, UiaError> {
            let started = Instant::now();
            let (elem, win, target_ref, is_password, bounds) =
                self.resolve_element(&params.selector)?;

            let has_vault = contains_vault_token(&params.text);
            let (text_to_type, used_vault_key_count) = if has_vault {
                let segments = parse_vault_template(&params.text);
                self.resolve_vault_text_for_type(
                    &elem,
                    &win,
                    params,
                    is_password,
                    bounds,
                    &segments,
                )?
            } else {
                (Zeroizing::new(params.text.clone()), 0)
            };

            // Preferred path: IUIAutomationValuePattern::SetValue (reliable & background-safe).
            // If `clear_first == false` and typing non-vault plain text, fall through to SendInput
            // so callers can append to existing content without overwriting.
            let used_value_pattern =
                (params.clear_first || has_vault) && try_value_pattern_set(&elem, &text_to_type);
            let method_used = if used_value_pattern {
                "value_pattern"
            } else {
                self.focus_window_hwnd(HWND(win.hwnd as *mut c_void))?;
                let _ = unsafe { elem.SetFocus() };
                thread::sleep(Duration::from_millis(25));
                if params.clear_first {
                    let _ = send_key_combo_win32(&ParsedKeyCombo {
                        modifiers: vec![0x11], // Ctrl
                        key_vk: b'A' as u16,
                        extended: false,
                    });
                    let _ = send_key_combo_win32(&ParsedKeyCombo {
                        modifiers: vec![],
                        key_vk: 0x08, // Backspace
                        extended: false,
                    });
                }
                send_unicode_string(text_to_type.as_str()).map_err(|e| {
                    if win.elevated {
                        UiaError::elevated_target(&win.process_name, &e)
                    } else {
                        UiaError::action_failed(e)
                    }
                })?;
                "send_input_unicode"
            };

            // Explicitly drop & zeroize secret buffer immediately.
            drop(text_to_type);

            Ok(DesktopActionResult {
                ok: true,
                action: "type".to_string(),
                elevated: Some(win.elevated),
                window: Some(win),
                target_ref,
                method_used: Some(method_used.to_string()),
                // NEVER echo resolved secret text!
                text: None,
                value: None,
                redacted_count: has_vault.then_some(used_vault_key_count),
                locked: Some(false),
                error: None,
                error_code: None,
                duration_ms: Some(started.elapsed().as_millis() as u64),
            })
        }

        fn select_dropdown_or_value(
            &self,
            elem: &IUIAutomationElement,
            win_hwnd: isize,
            ctrl_name: &str,
            want: &str,
        ) -> Option<&'static str> {
            // Expand ComboBox if it supports ExpandCollapsePattern so dropdown items materialize.
            let expand_pat = unsafe {
                elem.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                    UIA_ExpandCollapsePatternId,
                )
            }
            .ok();
            let expanded = expand_pat
                .as_ref()
                .is_some_and(|ep| unsafe { ep.Expand() }.is_ok());
            if expanded {
                thread::sleep(Duration::from_millis(60));
            }

            let mut matched_item = find_matching_list_item(&self.walker, elem, want);
            // For Win32 ComboBox popups parented under the window or desktop, also check root.
            if matched_item.is_none() && ctrl_name == "ComboBox" {
                if let Ok(win_root) =
                    unsafe { self.automation.ElementFromHandle(HWND(win_hwnd as *mut c_void)) }
                {
                    matched_item = find_matching_list_item(&self.walker, &win_root, want);
                }
            }

            let mut method_used = matched_item.and_then(|item| activate_list_item(&item));

            if expanded {
                if let Some(ref ep) = expand_pat {
                    let _ = unsafe { ep.Collapse() };
                }
            }

            // Win32 native ComboBox fallback (handles DropDownList when ComboLBox is desktop-parented).
            if method_used.is_none() && ctrl_name == "ComboBox" {
                if let Ok(native_hwnd) = unsafe { elem.CurrentNativeWindowHandle() } {
                    if !native_hwnd.0.is_null() && select_win32_combobox_item(native_hwnd, want) {
                        method_used = Some("win32_cb_setcursel");
                    }
                }
            }

            // Editable ComboBox ValuePattern fallback.
            if method_used.is_none() && try_value_pattern_set(elem, want) {
                method_used = Some("value_pattern");
            }

            method_used
        }

        fn select(&mut self, params: &SelectParams) -> Result<DesktopActionResult, UiaError> {
            let started = Instant::now();
            let (elem, win, target_ref, _, _) = self.resolve_element(&params.selector)?;
            let ctrl_type_id = unsafe { elem.CurrentControlType() }.unwrap_or_default();
            let (_, ctrl_name) = classify_control_type(ctrl_type_id);
            let want = params.value.trim();
            if want.is_empty() {
                return Err(UiaError::action_failed(
                    "uia.select requires a non-empty 'value'",
                ));
            }

            let method_used = if matches!(ctrl_name, "ListItem" | "TabItem" | "RadioButton") {
                select_direct_item(&elem)?
            } else {
                self.select_dropdown_or_value(&elem, win.hwnd, ctrl_name, want)
            };

            let method = method_used.ok_or_else(|| {
                UiaError::action_failed(format!(
                    "Could not select option '{want}' on {ctrl_name} control"
                ))
            })?;

            let (redacted_val, red_count) = self.redaction.redact_text(want);

            Ok(DesktopActionResult {
                ok: true,
                action: "select".to_string(),
                elevated: Some(win.elevated),
                window: Some(win),
                target_ref,
                method_used: Some(method.to_string()),
                text: None,
                value: Some(redacted_val),
                redacted_count: Some(red_count),
                locked: Some(false),
                error: None,
                error_code: None,
                duration_ms: Some(started.elapsed().as_millis() as u64),
            })
        }

        fn key(&self, params: &KeyParams) -> Result<DesktopActionResult, UiaError> {
            let started = Instant::now();
            let parsed = parse_key_combo(&params.combo).map_err(UiaError::action_failed)?;

            let win = if !params.window.is_empty() {
                let w = self.resolve_window_info(&params.window)?;
                self.focus_window_hwnd(HWND(w.hwnd as *mut c_void))?;
                Some(w)
            } else {
                let fg = unsafe { GetForegroundWindow() };
                self.build_window_info(fg, fg)
            };

            let elevated = win.as_ref().map(|w| w.elevated).unwrap_or(false);
            let proc_name = win
                .as_ref()
                .map(|w| w.process_name.as_str())
                .unwrap_or("unknown");

            send_key_combo_win32(&parsed).map_err(|e| {
                if elevated {
                    UiaError::elevated_target(proc_name, &e)
                } else {
                    UiaError::action_failed(e)
                }
            })?;

            Ok(DesktopActionResult {
                ok: true,
                action: "key".to_string(),
                window: win,
                target_ref: None,
                method_used: Some("send_input_key".to_string()),
                text: Some(params.combo.clone()),
                value: None,
                redacted_count: None,
                locked: Some(false),
                elevated: Some(elevated),
                error: None,
                error_code: None,
                duration_ms: Some(started.elapsed().as_millis() as u64),
            })
        }

        fn read_text(&mut self, selector: &ElementSelector) -> Result<DesktopActionResult, UiaError> {
            let started = Instant::now();
            if !selector.has_element_criteria() {
                return self.read_window_text_snapshot(selector, started);
            }

            let (elem, win, target_ref, is_password, _) = self.resolve_element(selector)?;
            if is_password {
                return Ok(DesktopActionResult {
                    ok: true,
                    action: "read_text".to_string(),
                    elevated: Some(win.elevated),
                    window: Some(win),
                    target_ref,
                    method_used: Some("password_masked".to_string()),
                    text: Some("[password]".to_string()),
                    value: Some("[password]".to_string()),
                    redacted_count: Some(0),
                    locked: Some(false),
                    error: None,
                    error_code: None,
                    duration_ms: Some(started.elapsed().as_millis() as u64),
                });
            }

            let ctrl_type_id = unsafe { elem.CurrentControlType() }.unwrap_or_default();
            let (_, ctrl_name) = classify_control_type(ctrl_type_id);
            let (raw_val, _, _) = read_element_value_and_state(&elem, ctrl_name);
            let raw_name = bstr_to_string(unsafe { elem.CurrentName() }.ok());
            let raw_text = match raw_val {
                Some(v) if !v.is_empty() => v,
                _ => raw_name,
            };
            let (redacted_text, red_count) = self.redaction.redact_text(&raw_text);

            Ok(DesktopActionResult {
                ok: true,
                action: "read_text".to_string(),
                elevated: Some(win.elevated),
                window: Some(win),
                target_ref,
                method_used: Some("uia_element_text".to_string()),
                text: Some(redacted_text.clone()),
                value: Some(redacted_text),
                redacted_count: Some(red_count),
                locked: Some(false),
                error: None,
                error_code: None,
                duration_ms: Some(started.elapsed().as_millis() as u64),
            })
        }

        fn read_window_text_snapshot(
            &mut self,
            selector: &ElementSelector,
            started: Instant,
        ) -> Result<DesktopActionResult, UiaError> {
            let obs = self.observe(&ObserveParams {
                window: selector.window_selector(),
                max_elements: DEFAULT_MAX_ELEMENTS,
                max_depth: DEFAULT_MAX_DEPTH,
                include_screenshot: false,
            })?;

            let mut lines: Vec<String> = Vec::new();
            if !obs.window.title.is_empty() {
                lines.push(obs.window.title.clone());
            }
            for el in &obs.elements {
                if el.is_password {
                    continue;
                }
                if let Some(ref v) = el.value {
                    if !v.is_empty() {
                        lines.push(v.clone());
                        continue;
                    }
                }
                if !el.name.is_empty() {
                    lines.push(el.name.clone());
                }
            }
            let joined = lines.join("\n");
            let (redacted_text, extra_red) = self.redaction.redact_text(&joined);

            Ok(DesktopActionResult {
                ok: true,
                action: "read_text".to_string(),
                elevated: Some(obs.elevated),
                window: Some(obs.window),
                target_ref: None,
                method_used: Some("uia_window_text".to_string()),
                text: Some(redacted_text),
                value: None,
                redacted_count: Some(obs.redacted_count + extra_red),
                locked: Some(false),
                error: None,
                error_code: None,
                duration_ms: Some(started.elapsed().as_millis() as u64),
            })
        }
    }

    fn window_matches_selector(w: &DesktopWindowInfo, selector: &WindowSelector) -> bool {
        if let Some(pid) = selector.pid {
            if w.pid != pid {
                return false;
            }
        }
        if let Some(ref proc_filter) = selector.process_name {
            if !matches_process_name(&w.process_name, proc_filter) {
                return false;
            }
        }
        if let Some(ref title_sub) = selector.title_contains {
            if !w
                .title
                .to_ascii_lowercase()
                .contains(&title_sub.to_ascii_lowercase())
            {
                return false;
            }
        }
        if let Some(ref app) = selector.app {
            let app_l = app.to_ascii_lowercase();
            let proc_match = matches_process_name(&w.process_name, app);
            let title_match = w.title.to_ascii_lowercase().contains(&app_l);
            if !proc_match && !title_match {
                return false;
            }
        }
        true
    }

    unsafe fn attach_and_focus_foreground(hwnd: HWND) {
        let fg = GetForegroundWindow();
        let fg_tid = if !fg.0.is_null() {
            GetWindowThreadProcessId(fg, None)
        } else {
            0
        };
        let target_tid = GetWindowThreadProcessId(hwnd, None);
        let cur_tid = GetCurrentThreadId();

        if fg_tid != 0 && fg_tid != cur_tid {
            let _ = AttachThreadInput(cur_tid, fg_tid, true);
        }
        if target_tid != 0 && target_tid != cur_tid {
            let _ = AttachThreadInput(cur_tid, target_tid, true);
        }

        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);

        if target_tid != 0 && target_tid != cur_tid {
            let _ = AttachThreadInput(cur_tid, target_tid, false);
        }
        if fg_tid != 0 && fg_tid != cur_tid {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }
    }

    fn try_invoke(elem: &IUIAutomationElement) -> bool {
        unsafe { elem.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }
            .is_ok_and(|inv| unsafe { inv.Invoke() }.is_ok())
    }

    fn try_toggle(elem: &IUIAutomationElement) -> bool {
        unsafe { elem.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) }
            .is_ok_and(|t| unsafe { t.Toggle() }.is_ok())
    }

    fn try_select_item(elem: &IUIAutomationElement) -> bool {
        unsafe {
            elem.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                UIA_SelectionItemPatternId,
            )
        }
        .is_ok_and(|sel| unsafe { sel.Select() }.is_ok())
    }

    fn try_pattern_click(elem: &IUIAutomationElement, ctrl_name: &str) -> Option<&'static str> {
        if ctrl_name == "CheckBox" && try_toggle(elem) {
            return Some("toggle_pattern");
        }
        if matches!(ctrl_name, "RadioButton" | "ListItem" | "TabItem") && try_select_item(elem) {
            return Some("selection_item_pattern");
        }
        if try_invoke(elem) {
            return Some("invoke_pattern");
        }
        if try_toggle(elem) {
            return Some("toggle_pattern");
        }
        if try_select_item(elem) {
            return Some("selection_item_pattern");
        }
        None
    }

    fn try_value_pattern_set(elem: &IUIAutomationElement, value: &str) -> bool {
        let Ok(val_pat) =
            (unsafe { elem.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) })
        else {
            return false;
        };
        let is_readonly = unsafe { val_pat.CurrentIsReadOnly() }
            .map(|b| b.as_bool())
            .unwrap_or(true);
        if is_readonly {
            return false;
        }
        let bstr = BSTR::from(value);
        unsafe { val_pat.SetValue(&bstr) }.is_ok()
    }

    fn scroll_into_view(elem: &IUIAutomationElement) {
        if let Ok(scroll) = unsafe {
            elem.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
        } {
            let _ = unsafe { scroll.ScrollIntoView() };
        }
    }

    fn select_direct_item(elem: &IUIAutomationElement) -> Result<Option<&'static str>, UiaError> {
        let Ok(sel) = (unsafe {
            elem.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                UIA_SelectionItemPatternId,
            )
        }) else {
            return Ok(None);
        };
        scroll_into_view(elem);
        unsafe { sel.Select() }
            .map_err(|e| UiaError::action_failed(format!("Select() failed: {e}")))?;
        Ok(Some("selection_item_pattern"))
    }

    fn activate_list_item(item: &IUIAutomationElement) -> Option<&'static str> {
        scroll_into_view(item);
        if try_select_item(item) {
            return Some("selection_item_pattern");
        }
        if try_invoke(item) {
            return Some("invoke_pattern");
        }
        let item_bounds = read_element_bounds(item)?;
        let (cx, cy) = item_bounds.center();
        send_mouse_click(cx, cy).ok().map(|()| "send_input_mouse")
    }

    unsafe fn query_process_name(hproc: HANDLE) -> String {
        let mut path_buf = [0u16; 1024];
        let mut size = path_buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            hproc,
            PROCESS_NAME_WIN32,
            PWSTR(path_buf.as_mut_ptr()),
            &mut size,
        )
        .is_ok();
        if !ok {
            return "unknown".to_string();
        }
        let full = String::from_utf16_lossy(&path_buf[..size as usize]);
        Path::new(&full)
            .file_name()
            .map(|f| f.to_string_lossy().into_owned())
            .unwrap_or(full)
    }

    unsafe fn query_token_elevated(hproc: HANDLE) -> bool {
        let mut htoken = HANDLE::default();
        if OpenProcessToken(hproc, TOKEN_QUERY, &mut htoken).is_err() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let _tok_guard = HandleGuard(htoken);
        let mut elev = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        GetTokenInformation(
            htoken,
            TokenElevation,
            Some(&mut elev as *mut TOKEN_ELEVATION as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
        .is_ok()
            && elev.TokenIsElevated != 0
    }

    fn query_process_info_and_elevation(pid: u32) -> (String, bool) {
        if pid == 0 {
            return ("unknown".to_string(), false);
        }
        unsafe {
            let Ok(hproc) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                // ERROR_ACCESS_DENIED on PROCESS_QUERY_LIMITED_INFORMATION signals
                // a higher-privilege/PPL/elevated target process (UIPI).
                let elevated = GetLastError() == ERROR_ACCESS_DENIED;
                return ("elevated-process".to_string(), elevated);
            };
            let _proc_guard = HandleGuard(hproc);
            (query_process_name(hproc), query_token_elevated(hproc))
        }
    }

    fn is_window_cloaked(hwnd: HWND) -> bool {
        let mut cloaked: u32 = 0;
        let hr = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut c_void,
                std::mem::size_of::<u32>() as u32,
            )
        };
        hr.is_ok() && cloaked != 0
    }

    fn get_window_title(hwnd: HWND) -> String {
        unsafe {
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return String::new();
            }
            let mut buf = vec![0u16; (len as usize) + 1];
            let copied = GetWindowTextW(hwnd, &mut buf);
            if copied <= 0 {
                return String::new();
            }
            String::from_utf16_lossy(&buf[..copied as usize])
        }
    }

    fn get_window_bounds(hwnd: HWND) -> Option<BoundingBox> {
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok() {
            let w = (rect.right - rect.left).max(0) as u32;
            let h = (rect.bottom - rect.top).max(0) as u32;
            Some(BoundingBox::new(rect.left, rect.top, w, h))
        } else {
            None
        }
    }

    fn matches_process_name(actual: &str, filter: &str) -> bool {
        let a = actual.trim().to_ascii_lowercase();
        let f = filter.trim().to_ascii_lowercase();
        let f_stripped = f.strip_prefix("app:").unwrap_or(&f);
        let a_no_exe = a.strip_suffix(".exe").unwrap_or(&a);
        let f_no_exe = f_stripped.strip_suffix(".exe").unwrap_or(f_stripped);
        a == f_stripped || a_no_exe == f_no_exe
    }

    fn bstr_to_string(b: Option<BSTR>) -> String {
        b.map(|s| s.to_string()).unwrap_or_default()
    }

    fn read_element_bounds(elem: &IUIAutomationElement) -> Option<BoundingBox> {
        let rect = unsafe { elem.CurrentBoundingRectangle() }.ok()?;
        let w = (rect.right - rect.left).max(0) as u32;
        let h = (rect.bottom - rect.top).max(0) as u32;
        Some(BoundingBox::new(rect.left, rect.top, w, h))
    }

    fn detect_is_password(elem: &IUIAutomationElement, control_type: &str) -> bool {
        if unsafe { elem.CurrentIsPassword() }
            .map(|b| b.as_bool())
            .unwrap_or(false)
        {
            return true;
        }
        if control_type != "Edit" {
            return false;
        }
        let Ok(native_hwnd) = (unsafe { elem.CurrentNativeWindowHandle() }) else {
            return false;
        };
        if native_hwnd.0.is_null() {
            return false;
        }
        let style = unsafe { GetWindowLongW(native_hwnd, GWL_STYLE) };
        if (style & ES_PASSWORD) != 0 {
            return true;
        }
        let pw_char =
            unsafe { SendMessageW(native_hwnd, EM_GETPASSWORDCHAR, WPARAM(0), LPARAM(0)) };
        pw_char.0 != 0
    }

    fn classify_control_type(
        id: windows::Win32::UI::Accessibility::UIA_CONTROLTYPE_ID,
    ) -> (bool, &'static str) {
        if id == UIA_EditControlTypeId {
            (true, "Edit")
        } else if id == UIA_ButtonControlTypeId {
            (true, "Button")
        } else if id == UIA_ComboBoxControlTypeId {
            (true, "ComboBox")
        } else if id == UIA_CheckBoxControlTypeId {
            (true, "CheckBox")
        } else if id == UIA_RadioButtonControlTypeId {
            (true, "RadioButton")
        } else if id == UIA_ListControlTypeId {
            (true, "List")
        } else if id == UIA_ListItemControlTypeId {
            (true, "ListItem")
        } else if id == UIA_TabItemControlTypeId {
            (true, "TabItem")
        } else if id == UIA_MenuItemControlTypeId {
            (true, "MenuItem")
        } else if id == UIA_TextControlTypeId {
            (true, "Text")
        } else if id == UIA_DocumentControlTypeId {
            (true, "Document")
        } else if id == UIA_WindowControlTypeId {
            (true, "Window")
        } else if id == UIA_PaneControlTypeId {
            (true, "Pane")
        } else if id == UIA_HyperlinkControlTypeId {
            (true, "Hyperlink")
        } else if id == UIA_SliderControlTypeId {
            (true, "Slider")
        } else if id == UIA_DataItemControlTypeId {
            (true, "DataItem")
        } else if id == UIA_TreeItemControlTypeId {
            (true, "TreeItem")
        } else {
            (false, "Other")
        }
    }

    fn read_selected_combobox_name(elem: &IUIAutomationElement) -> Option<String> {
        let sp = unsafe {
            elem.GetCurrentPatternAs::<IUIAutomationSelectionPattern>(UIA_SelectionPatternId)
        }
        .ok()?;
        let arr = unsafe { sp.GetCurrentSelection() }.ok()?;
        if unsafe { arr.Length() }.unwrap_or(0) <= 0 {
            return None;
        }
        let first = unsafe { arr.GetElement(0) }.ok()?;
        let name = bstr_to_string(unsafe { first.CurrentName() }.ok());
        (!name.is_empty()).then_some(name)
    }

    fn read_element_value_and_state(
        elem: &IUIAutomationElement,
        control_type: &str,
    ) -> (Option<String>, Option<bool>, Option<bool>) {
        let mut value: Option<String> = None;

        if matches!(control_type, "Edit" | "ComboBox" | "Document" | "Slider") {
            value = unsafe {
                elem.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            }
            .ok()
            .and_then(|vp| unsafe { vp.CurrentValue() }.ok())
            .map(|b| b.to_string());
        }

        if value.is_none() && matches!(control_type, "Document" | "Edit") {
            value = unsafe {
                elem.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            }
            .ok()
            .and_then(|tp| unsafe { tp.DocumentRange() }.ok())
            .and_then(|range| unsafe { range.GetText(2000) }.ok())
            .map(|b| b.to_string());
        }

        if control_type == "ComboBox" && value.is_none() {
            value = read_selected_combobox_name(elem);
        }

        let is_checked = if control_type == "CheckBox" {
            unsafe {
                elem.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            }
            .ok()
            .and_then(|tp| unsafe { tp.CurrentToggleState() }.ok())
            .map(|state| state == ToggleState_On)
        } else {
            None
        };

        let is_selected = if matches!(
            control_type,
            "RadioButton" | "ListItem" | "TabItem" | "TreeItem"
        ) {
            unsafe {
                elem.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                    UIA_SelectionItemPatternId,
                )
            }
            .ok()
            .and_then(|sip| unsafe { sip.CurrentIsSelected() }.ok())
            .map(|sel| sel.as_bool())
        } else {
            None
        };

        (value, is_checked, is_selected)
    }

    fn push_children_reversed(
        walker: &IUIAutomationTreeWalker,
        parent: &IUIAutomationElement,
        next_depth: usize,
        stack: &mut Vec<(IUIAutomationElement, usize)>,
    ) {
        let mut children = Vec::new();
        let mut cur = unsafe { walker.GetFirstChildElement(parent) }.ok();
        let mut guard = 0usize;
        while let Some(child) = cur {
            if guard >= 256 {
                break;
            }
            guard += 1;
            let next = unsafe { walker.GetNextSiblingElement(&child) }.ok();
            children.push(child);
            cur = next;
        }
        for child in children.into_iter().rev() {
            stack.push((child, next_depth));
        }
    }

    fn find_matching_list_item(
        walker: &IUIAutomationTreeWalker,
        root: &IUIAutomationElement,
        want: &str,
    ) -> Option<IUIAutomationElement> {
        let want_l = want.to_ascii_lowercase();
        let mut stack: Vec<(IUIAutomationElement, usize)> = Vec::new();
        push_children_reversed(walker, root, 1, &mut stack);

        let mut partial: Option<IUIAutomationElement> = None;
        let mut visited = 0usize;

        while let Some((elem, depth)) = stack.pop() {
            if visited >= 500 {
                break;
            }
            visited += 1;

            let ctrl_id = unsafe { elem.CurrentControlType() }.unwrap_or_default();
            if ctrl_id == UIA_ListItemControlTypeId || ctrl_id == UIA_MenuItemControlTypeId {
                let name = bstr_to_string(unsafe { elem.CurrentName() }.ok());
                let name_l = name.trim().to_ascii_lowercase();
                if name_l == want_l {
                    return Some(elem);
                }
                if partial.is_none() && name_l.contains(&want_l) {
                    partial = Some(elem.clone());
                }
            }
            if depth < 6 {
                push_children_reversed(walker, &elem, depth + 1, &mut stack);
            }
        }

        partial
    }

    fn select_win32_combobox_item(hwnd: HWND, value: &str) -> bool {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::UI::WindowsAndMessaging::{GetDlgCtrlID, GetParent};

        let wide: Vec<u16> = OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        unsafe {
            let mut idx = SendMessageW(
                hwnd,
                CB_FINDSTRINGEXACT,
                WPARAM(usize::MAX),
                LPARAM(wide.as_ptr() as isize),
            )
            .0;
            if idx < 0 {
                idx = SendMessageW(
                    hwnd,
                    CB_FINDSTRING,
                    WPARAM(usize::MAX),
                    LPARAM(wide.as_ptr() as isize),
                )
                .0;
            }
            if idx < 0 {
                return false;
            }
            let res = SendMessageW(hwnd, CB_SETCURSEL, WPARAM(idx as usize), LPARAM(0)).0;
            if res < 0 {
                return false;
            }
            // Notify parent window so WinForms fires SelectedIndexChanged.
            let Ok(parent) = GetParent(hwnd) else {
                return true;
            };
            if !parent.0.is_null() {
                let ctrl_id = GetDlgCtrlID(hwnd) as usize;
                let wparam = ((CBN_SELCHANGE & 0xFFFF) << 16) | (ctrl_id & 0xFFFF);
                let _ = SendMessageW(
                    parent,
                    WM_COMMAND,
                    WPARAM(wparam),
                    LPARAM(hwnd.0 as isize),
                );
            }
            true
        }
    }

    fn send_mouse_click(x: i32, y: i32) -> Result<(), String> {
        unsafe {
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);

            let norm_x = (((x - vx) as i64 * 65535) / (vw - 1).max(1) as i64).clamp(0, 65535) as i32;
            let norm_y = (((y - vy) as i64 * 65535) / (vh - 1).max(1) as i64).clamp(0, 65535) as i32;

            let move_input = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: norm_x,
                        dy: norm_y,
                        mouseData: 0,
                        dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            };
            let down_input = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: 0,
                        dwFlags: MOUSEEVENTF_LEFTDOWN,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            };
            let up_input = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: 0,
                        dwFlags: MOUSEEVENTF_LEFTUP,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            };

            let inputs = [move_input, down_input, up_input];
            let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            if sent as usize != inputs.len() {
                return Err(format!(
                    "SendInput mouse click failed (sent {sent}/{})",
                    inputs.len()
                ));
            }
            Ok(())
        }
    }

    fn send_unicode_string(text: &str) -> Result<(), String> {
        let mut utf16: Vec<u16> = text.encode_utf16().collect();
        let mut inputs: Vec<INPUT> = Vec::with_capacity(utf16.len() * 2);

        for &code_unit in &utf16 {
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(0),
                        wScan: code_unit,
                        dwFlags: KEYEVENTF_UNICODE,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(0),
                        wScan: code_unit,
                        dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }

        let res = if inputs.is_empty() {
            Ok(())
        } else {
            let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
            if sent as usize == inputs.len() {
                Ok(())
            } else {
                Err(format!(
                    "SendInput Unicode typing failed (sent {sent}/{})",
                    inputs.len()
                ))
            }
        };

        // Zeroize UTF-16 keystroke buffers immediately so secrets do not linger in RAM.
        for unit in &mut utf16 {
            unsafe { std::ptr::write_volatile(unit, 0) };
        }
        for inp in &mut inputs {
            unsafe {
                std::ptr::write_volatile(&mut inp.Anonymous.ki.wScan, 0);
            }
        }

        res
    }

    fn send_key_combo_win32(combo: &ParsedKeyCombo) -> Result<(), String> {
        let mut inputs: Vec<INPUT> = Vec::with_capacity(combo.modifiers.len() * 2 + 2);

        for &mod_vk in &combo.modifiers {
            inputs.push(make_vk_input(mod_vk, false, false));
        }
        inputs.push(make_vk_input(combo.key_vk, combo.extended, false));
        inputs.push(make_vk_input(combo.key_vk, combo.extended, true));
        for &mod_vk in combo.modifiers.iter().rev() {
            inputs.push(make_vk_input(mod_vk, false, true));
        }

        let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
        if sent as usize != inputs.len() {
            return Err(format!(
                "SendInput key combo failed (sent {sent}/{})",
                inputs.len()
            ));
        }
        Ok(())
    }

    fn make_vk_input(vk: u16, extended: bool, key_up: bool) -> INPUT {
        let mut flags = KEYBD_EVENT_FLAGS(0);
        if extended {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if key_up {
            flags |= KEYEVENTF_KEYUP;
        }
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: 0,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_vault_templates_correctly() {
        assert!(!contains_vault_token("hello world"));
        assert!(contains_vault_token("{{vault:desktop_canary}}"));
        assert!(contains_vault_token("prefix {{ vault:my_key-1.2 }} suffix"));

        let segs = parse_vault_template("user:{{vault:u_name}}:{{ vault:pw-1 }}");
        assert_eq!(
            segs,
            vec![
                TemplateSegment::Literal("user:".to_string()),
                TemplateSegment::VaultKey("u_name".to_string()),
                TemplateSegment::Literal(":".to_string()),
                TemplateSegment::VaultKey("pw-1".to_string()),
            ]
        );
    }

    #[test]
    fn parses_key_combos() {
        let enter = parse_key_combo("Enter").unwrap();
        assert!(enter.modifiers.is_empty());
        assert_eq!(enter.key_vk, 0x0D);
        assert!(!enter.extended);

        let ctrl_s = parse_key_combo("Ctrl+S").unwrap();
        assert_eq!(ctrl_s.modifiers, vec![0x11]);
        assert_eq!(ctrl_s.key_vk, b'S' as u16);

        let shift_tab = parse_key_combo("Shift+Tab").unwrap();
        assert_eq!(shift_tab.modifiers, vec![0x10]);
        assert_eq!(shift_tab.key_vk, 0x09);

        let down = parse_key_combo("Down").unwrap();
        assert_eq!(down.key_vk, 0x28);
        assert!(down.extended);

        assert!(parse_key_combo("").is_err());
        assert!(parse_key_combo("FooMod+A").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn mta_worker_spawns_and_lists_windows_cleanly() {
        let redaction = Arc::new(RedactionRegistry::new());
        let mut worker =
            UiaWorkerHandle::spawn("karta-host-ut/vault/".to_string(), redaction)
                .expect("spawn dedicated MTA COM UIA worker");
        assert!(worker.is_mta_initialized());
        let windows = worker.list_windows(false).expect("enumerate visible windows");
        // Just verify enumeration returns well-formed structures and cleans up cleanly.
        for w in &windows {
            assert_ne!(w.hwnd, 0);
        }
        worker.shutdown();
    }
}
