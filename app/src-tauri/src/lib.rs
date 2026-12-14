//! Karta Tauri 2 desktop shell entry library.
//!
//! Coordinates:
//! - System tray (`Open Karta`, `Emergency Stop (Ctrl+Shift+K)`, `Core Status`, `Quit Karta`)
//! - Lite-tier RAM Rule #3 (§2.5): closing/minimizing destroys the WebView2 `main` window
//! - Global hotkeys: `Ctrl+Shift+K` (two-stage kill switch), `Alt+Space` (configurable PTT)
//! - Current-user-SID verified named-pipe JSON-RPC 2.0 client to `karta-core`
//! - Native `.gguf` file picker with zero licence checkbox gate (§11 #5)

pub mod core_client;
pub mod file_picker;
pub mod kill_switch;
pub mod pipe_security;
pub mod tray_lifecycle;

use crate::core_client::CoreClient;
use crate::file_picker::{open_external_https_url, pick_gguf_dialog, PickedGgufFile};
use crate::kill_switch::{
    execute_two_stage_kill_switch, KillSwitchReport, KillSwitchRequest, WindowsKillSwitchPlatform,
    KILL_SWITCH_HARD_TIMEOUT_MS,
};
use crate::tray_lifecycle::{TrayLifecycleSnapshot, TrayWindowController, WindowDirective};
use serde::Serialize;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub const DEFAULT_KILL_SWITCH_HOTKEY: &str = "Ctrl+Shift+K";
pub const DEFAULT_PTT_HOTKEY: &str = "Alt+Space";

pub struct ShellState {
    pub core_client: Arc<CoreClient>,
    pub tray_controller: Mutex<TrayWindowController>,
    pub ptt_hotkey: Mutex<String>,
    pub ptt_active: Mutex<bool>,
}

impl Default for ShellState {
    fn default() -> Self {
        Self {
            core_client: Arc::new(CoreClient::from_env()),
            tray_controller: Mutex::new(TrayWindowController::new()),
            ptt_hotkey: Mutex::new(DEFAULT_PTT_HOTKEY.to_string()),
            ptt_active: Mutex::new(false),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    pub pipe_name: String,
    pub stop_event_name: String,
    pub kill_switch_hotkey: String,
    pub ptt_hotkey: String,
    pub ptt_active: bool,
    pub last_known_core_pid: Option<u32>,
    pub lite_ram_destroy_on_tray: bool,
    pub lifecycle: TrayLifecycleSnapshot,
}

fn create_main_window(app: &AppHandle, navigate_view: Option<&str>) {
    if app.get_webview_window("main").is_some() {
        return;
    }
    let make_builder = || {
        WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
            .title("Karta — Local Computer-Use Agent")
            .inner_size(1280.0, 820.0)
            .min_inner_size(940.0, 640.0)
            .resizable(true)
            .center()
    };
    let builder = match Image::from_bytes(include_bytes!("../icons/icon.png")) {
        Ok(icon) => make_builder().icon(icon).unwrap_or_else(|_| make_builder()),
        Err(_) => make_builder(),
    };
    let Ok(win) = builder.build() else {
        return;
    };
    let _ = win.show();
    let _ = win.set_focus();
    if let Some(view) = navigate_view {
        let _ = win.emit("karta://navigate", view);
    }
}

fn focus_main_window(app: &AppHandle, navigate_view: Option<&str>) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
    if let Some(view) = navigate_view {
        let _ = win.emit("karta://navigate", view);
    }
}

fn open_or_recreate_main_window(app: &AppHandle, navigate_view: Option<&str>) {
    let directive = {
        let state = app.state::<ShellState>();
        let mut ctrl = state.tray_controller.lock().expect("tray mutex poisoned");
        ctrl.on_tray_open()
    };

    match directive {
        WindowDirective::RecreateMainWindow => create_main_window(app, navigate_view),
        WindowDirective::FocusExistingWindow => focus_main_window(app, navigate_view),
        _ => {}
    }
}

fn destroy_main_webview_to_tray(app: &AppHandle, from_close: bool) {
    let directive = {
        let state = app.state::<ShellState>();
        let mut ctrl = state.tray_controller.lock().expect("tray mutex poisoned");
        if from_close {
            ctrl.on_close_requested()
        } else {
            ctrl.on_minimize_to_tray()
        }
    };

    if directive != WindowDirective::DestroyWebViewKeepTray {
        return;
    }
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    // Lite-tier RAM Rule #3 (§2.5): destroy WebView2 rather than hiding it in RAM.
    let _ = win.destroy();
}

fn run_kill_switch_from_shell(
    app: &AppHandle,
    source: String,
    reason: String,
    explicit_pid: Option<u32>,
) -> KillSwitchReport {
    let state = app.state::<ShellState>();
    let pipe_name = state.core_client.pipe_name().to_string();
    let stop_event_name = state.core_client.stop_event_name().to_string();
    let core_pid = explicit_pid.or_else(|| state.core_client.last_known_core_pid());

    let req = KillSwitchRequest {
        stop_event_name,
        pipe_name,
        source,
        reason,
        core_pid,
        grace_timeout_ms: KILL_SWITCH_HARD_TIMEOUT_MS,
    };

    let report = execute_two_stage_kill_switch(&WindowsKillSwitchPlatform, &req);
    if report.graceful_exit || report.hard_killed {
        state.core_client.set_last_known_core_pid(None);
    }
    let _ = app.emit("karta://kill-switch", &report);
    report
}

fn register_global_hotkeys(app: &AppHandle) {
    let ks_app = app.clone();
    let _ = app
        .global_shortcut()
        .on_shortcut(DEFAULT_KILL_SWITCH_HOTKEY, move |_app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                let app_handle = ks_app.clone();
                std::thread::spawn(move || {
                    let _ = run_kill_switch_from_shell(
                        &app_handle,
                        "hotkey".to_string(),
                        "Global Kill Switch (Ctrl+Shift+K)".to_string(),
                        None,
                    );
                });
            }
        });

    let ptt_accel = app
        .state::<ShellState>()
        .ptt_hotkey
        .lock()
        .expect("ptt hotkey mutex")
        .clone();
    let _ = register_ptt_shortcut(app, &ptt_accel);
}

fn register_ptt_shortcut(app: &AppHandle, accelerator: &str) -> Result<(), String> {
    let ptt_app = app.clone();
    app.global_shortcut()
        .on_shortcut(accelerator, move |_app, _shortcut, event| {
            let active = match event.state {
                ShortcutState::Pressed => true,
                ShortcutState::Released => false,
            };
            let state = ptt_app.state::<ShellState>();
            if let Ok(mut guard) = state.ptt_active.lock() {
                *guard = active;
            }
            let _ = ptt_app.emit(
                "karta://ptt-state",
                serde_json::json!({
                    "active": active,
                    "source": "hotkey",
                }),
            );
        })
        .map_err(|e| format!("Failed to register PTT hotkey '{accelerator}': {e}"))
}

#[tauri::command]
async fn core_rpc(
    state: tauri::State<'_, ShellState>,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    let client = state.core_client.clone();
    tauri::async_runtime::spawn_blocking(move || client.call(&method, params))
        .await
        .map_err(|e| format!("RPC worker join error: {e}"))?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn trigger_kill_switch(
    app: AppHandle,
    source: Option<String>,
    reason: Option<String>,
    core_pid: Option<u32>,
) -> Result<KillSwitchReport, String> {
    let src = source.unwrap_or_else(|| "tauri".to_string());
    let rsn = reason.unwrap_or_else(|| "User clicked Emergency Stop (रुको)".to_string());
    tauri::async_runtime::spawn_blocking(move || {
        run_kill_switch_from_shell(&app, src, rsn, core_pid)
    })
    .await
    .map_err(|e| format!("Kill switch worker error: {e}"))
}

#[tauri::command]
async fn pick_local_gguf() -> Result<Option<PickedGgufFile>, String> {
    tauri::async_runtime::spawn_blocking(pick_gguf_dialog)
        .await
        .map_err(|e| format!("File picker thread error: {e}"))?
}

#[tauri::command]
fn minimize_to_tray(app: AppHandle) -> Result<(), String> {
    destroy_main_webview_to_tray(&app, false);
    Ok(())
}

#[tauri::command]
fn get_shell_info(state: tauri::State<'_, ShellState>) -> ShellInfo {
    let lifecycle = state
        .tray_controller
        .lock()
        .expect("tray mutex")
        .snapshot();
    let ptt_hotkey = state.ptt_hotkey.lock().expect("ptt hotkey").clone();
    let ptt_active = *state.ptt_active.lock().expect("ptt active");
    ShellInfo {
        pipe_name: state.core_client.pipe_name().to_string(),
        stop_event_name: state.core_client.stop_event_name().to_string(),
        kill_switch_hotkey: DEFAULT_KILL_SWITCH_HOTKEY.to_string(),
        ptt_hotkey,
        ptt_active,
        last_known_core_pid: state.core_client.last_known_core_pid(),
        lite_ram_destroy_on_tray: true,
        lifecycle,
    }
}

#[tauri::command]
fn set_ptt_hotkey(
    app: AppHandle,
    state: tauri::State<'_, ShellState>,
    accelerator: String,
) -> Result<String, String> {
    let trimmed = accelerator.trim().to_string();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(DEFAULT_KILL_SWITCH_HOTKEY) {
        return Err("Invalid PTT hotkey or conflicts with Kill Switch (Ctrl+Shift+K)".to_string());
    }
    let old = state.ptt_hotkey.lock().expect("ptt hotkey").clone();
    if old != trimmed {
        let _ = app.global_shortcut().unregister(old.as_str());
        register_ptt_shortcut(&app, &trimmed)?;
        *state.ptt_hotkey.lock().expect("ptt hotkey") = trimmed.clone();
    }
    Ok(trimmed)
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    open_external_https_url(&url)
}

fn handle_tray_menu_event(app: &AppHandle, event_id: &str) {
    match event_id {
        "open_karta" => open_or_recreate_main_window(app, None),
        "emergency_stop" => {
            let app_handle = app.clone();
            std::thread::spawn(move || {
                let _ = run_kill_switch_from_shell(
                    &app_handle,
                    "tauri".to_string(),
                    "Tray Emergency Stop".to_string(),
                    None,
                );
            });
        }
        "core_status" => open_or_recreate_main_window(app, Some("live")),
        "quit_karta" => {
            {
                let state = app.state::<ShellState>();
                let mut ctrl = state.tray_controller.lock().expect("tray mutex");
                ctrl.on_quit_requested();
            }
            app.exit(0);
        }
        _ => {}
    }
}

fn handle_tray_icon_event(app: &AppHandle, event: TrayIconEvent) {
    match event {
        TrayIconEvent::DoubleClick {
            button: MouseButton::Left,
            ..
        } => open_or_recreate_main_window(app, None),
        TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } if app.get_webview_window("main").is_none() => {
            // Single left-click also restores if WebView2 was destroyed in tray.
            open_or_recreate_main_window(app, None);
        }
        _ => {}
    }
}

fn setup_system_tray(app: &AppHandle) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "open_karta", "Open Karta", true, None::<&str>)?;
    let stop_item = MenuItem::with_id(
        app,
        "emergency_stop",
        "Emergency Stop (Ctrl+Shift+K)",
        true,
        None::<&str>,
    )?;
    let status_item = MenuItem::with_id(app, "core_status", "Core Status", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit_karta", "Quit Karta", true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&open_item, &stop_item, &status_item, &sep, &quit_item])?;

    let icon = Image::from_bytes(include_bytes!("../icons/tray.png"))?;

    TrayIconBuilder::with_id("karta-tray")
        .icon(icon)
        .tooltip("Karta — Local Computer-Use Agent")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_tray_menu_event(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| handle_tray_icon_event(tray.app_handle(), event))
        .build(app)?;

    Ok(())
}

fn handle_main_window_event(window: &tauri::Window, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            let directive = {
                let state = window.state::<ShellState>();
                let mut ctrl = state.tray_controller.lock().expect("tray mutex");
                ctrl.on_close_requested()
            };
            if directive == WindowDirective::DestroyWebViewKeepTray {
                // Destroy WebView2 completely (not hide!) so Lite-tier RAM is reclaimed.
                api.prevent_close();
                let _ = window.destroy();
            }
        }
        WindowEvent::Resized(_) if window.is_minimized().unwrap_or(false) => {
            destroy_main_webview_to_tray(window.app_handle(), false);
        }
        WindowEvent::Destroyed => {
            let state = window.state::<ShellState>();
            let mut ctrl = state.tray_controller.lock().expect("tray mutex");
            ctrl.on_window_destroyed();
        }
        _ => {}
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .manage(ShellState::default())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            core_rpc,
            trigger_kill_switch,
            pick_local_gguf,
            minimize_to_tray,
            get_shell_info,
            set_ptt_hotkey,
            open_external_url,
        ])
        .setup(|app| {
            setup_system_tray(app.handle())?;
            register_global_hotkeys(app.handle());
            Ok(())
        })
        .on_window_event(handle_main_window_event)
        .build(tauri::generate_context!())
        .expect("error while building Karta Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            let prevent = {
                let state = app_handle.state::<ShellState>();
                let ctrl = state.tray_controller.lock().expect("tray mutex");
                ctrl.should_prevent_exit()
            };
            if prevent {
                // Keep the tiny Rust tray host running after WebView2 is destroyed.
                api.prevent_exit();
            }
        }
    });
}
