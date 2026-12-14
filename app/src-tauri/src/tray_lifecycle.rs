//! System tray + Lite-tier RAM Rule #3 (§2.5) window-lifecycle state machine.
//!
//! Closing or minimizing the Karta window to tray MUST destroy the WebView2 `main`
//! window (releasing WebView2 RAM completely) while keeping only the tiny Rust tray
//! host alive. Clicking tray `Open Karta` or double-clicking the tray recreates the
//! `main` WebView2 window cleanly.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowLifecycleState {
    Visible,
    DestroyedInTray,
    Quitting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowDirective {
    DestroyWebViewKeepTray,
    RecreateMainWindow,
    FocusExistingWindow,
    KeepTrayAlive,
    ExitApp,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayLifecycleSnapshot {
    pub state: WindowLifecycleState,
    pub webview_destroyed_count: u64,
    pub webview_recreated_count: u64,
}

pub struct TrayWindowController {
    state: WindowLifecycleState,
    webview_destroyed_count: u64,
    webview_recreated_count: u64,
}

impl Default for TrayWindowController {
    fn default() -> Self {
        Self::new()
    }
}

impl TrayWindowController {
    pub fn new() -> Self {
        Self {
            state: WindowLifecycleState::Visible,
            webview_destroyed_count: 0,
            webview_recreated_count: 0,
        }
    }

    pub fn state(&self) -> WindowLifecycleState {
        self.state
    }

    pub fn snapshot(&self) -> TrayLifecycleSnapshot {
        TrayLifecycleSnapshot {
            state: self.state,
            webview_destroyed_count: self.webview_destroyed_count,
            webview_recreated_count: self.webview_recreated_count,
        }
    }

    /// User clicked window X button: destroy WebView2 to reclaim RAM and stay in tray (§2.5 #3).
    pub fn on_close_requested(&mut self) -> WindowDirective {
        if self.state == WindowLifecycleState::Quitting {
            return WindowDirective::ExitApp;
        }
        self.state = WindowLifecycleState::DestroyedInTray;
        self.webview_destroyed_count += 1;
        WindowDirective::DestroyWebViewKeepTray
    }

    /// User minimized window to tray: destroy WebView2 to reclaim RAM (§2.5 #3).
    pub fn on_minimize_to_tray(&mut self) -> WindowDirective {
        if self.state == WindowLifecycleState::Quitting {
            return WindowDirective::ExitApp;
        }
        if self.state == WindowLifecycleState::Visible {
            self.state = WindowLifecycleState::DestroyedInTray;
            self.webview_destroyed_count += 1;
        }
        WindowDirective::DestroyWebViewKeepTray
    }

    /// User clicked tray `Open Karta` or double-clicked the tray icon.
    pub fn on_tray_open(&mut self) -> WindowDirective {
        match self.state {
            WindowLifecycleState::DestroyedInTray => {
                self.state = WindowLifecycleState::Visible;
                self.webview_recreated_count += 1;
                WindowDirective::RecreateMainWindow
            }
            WindowLifecycleState::Visible => WindowDirective::FocusExistingWindow,
            WindowLifecycleState::Quitting => WindowDirective::ExitApp,
        }
    }

    /// User clicked tray `Quit Karta`: allow event loop to exit cleanly.
    pub fn on_quit_requested(&mut self) -> WindowDirective {
        self.state = WindowLifecycleState::Quitting;
        WindowDirective::ExitApp
    }

    /// Invoked on Tauri `RunEvent::ExitRequested`: prevents process exit unless user chose Quit.
    pub fn should_prevent_exit(&self) -> bool {
        self.state != WindowLifecycleState::Quitting
    }

    /// Invoked if the WebView2 window was destroyed externally.
    pub fn on_window_destroyed(&mut self) -> WindowDirective {
        if self.state == WindowLifecycleState::Quitting {
            return WindowDirective::ExitApp;
        }
        if self.state == WindowLifecycleState::Visible {
            self.state = WindowLifecycleState::DestroyedInTray;
            self.webview_destroyed_count += 1;
        }
        WindowDirective::KeepTrayAlive
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_and_minimize_destroy_webview_and_keep_tray_alive() {
        let mut ctrl = TrayWindowController::new();
        assert_eq!(ctrl.state(), WindowLifecycleState::Visible);
        assert!(ctrl.should_prevent_exit());

        // Closing destroys WebView2 (Lite-tier RAM Rule #3), keeping tray alive.
        assert_eq!(
            ctrl.on_close_requested(),
            WindowDirective::DestroyWebViewKeepTray
        );
        assert_eq!(ctrl.state(), WindowLifecycleState::DestroyedInTray);
        assert!(ctrl.should_prevent_exit());
        assert_eq!(ctrl.snapshot().webview_destroyed_count, 1);

        // Reopening from tray recreates the WebView2 window cleanly.
        assert_eq!(ctrl.on_tray_open(), WindowDirective::RecreateMainWindow);
        assert_eq!(ctrl.state(), WindowLifecycleState::Visible);
        assert_eq!(ctrl.snapshot().webview_recreated_count, 1);

        // Clicking tray open while already visible focuses instead of duplicating windows.
        assert_eq!(ctrl.on_tray_open(), WindowDirective::FocusExistingWindow);
        assert_eq!(ctrl.snapshot().webview_recreated_count, 1);

        // Minimize-to-tray also destroys WebView2.
        assert_eq!(
            ctrl.on_minimize_to_tray(),
            WindowDirective::DestroyWebViewKeepTray
        );
        assert_eq!(ctrl.state(), WindowLifecycleState::DestroyedInTray);
        assert_eq!(ctrl.snapshot().webview_destroyed_count, 2);

        // Quitting transitions to Quitting so RunEvent::ExitRequested lets the app exit.
        assert_eq!(ctrl.on_quit_requested(), WindowDirective::ExitApp);
        assert!(!ctrl.should_prevent_exit());
    }
}
