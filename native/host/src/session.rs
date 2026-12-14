//! Locked-PC and interactive Windows session detection (§1.1).
//!
//! Uses `ProcessIdToSessionId`, `WTSQuerySessionInformationW` (`WTSConnectState` +
//! `WTSSessionInfoEx`), and `OpenInputDesktop(0, false, DESKTOP_READOBJECTS)` to verify
//! that the current process lives in an active, unlocked interactive desktop session.
//!
//! Karta NEVER attempts to unlock the PC or bypass the lock screen.

use serde::{Deserialize, Serialize};

/// Exact Hinglish refusal message mandated by architecture-v6.1 §1.1.
pub const LOCKED_PC_MESSAGE_HINGLISH: &str =
    "PC locked hai — desktop actions ke liye unlock karein.";

/// JSON-RPC error code returned when desktop actions are refused because the PC is locked.
pub const RPC_ERR_PC_LOCKED: i32 = -32010;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSessionState {
    pub unlocked: bool,
    pub session_id: u32,
    pub is_interactive: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_hinglish: Option<String>,
}

impl DesktopSessionState {
    pub fn unlocked(session_id: u32) -> Self {
        Self {
            unlocked: true,
            session_id,
            is_interactive: true,
            reason: None,
            message_hinglish: None,
        }
    }

    pub fn locked(session_id: u32, is_interactive: bool, reason: impl Into<String>) -> Self {
        Self {
            unlocked: false,
            session_id,
            is_interactive,
            reason: Some(reason.into()),
            message_hinglish: Some(LOCKED_PC_MESSAGE_HINGLISH.to_string()),
        }
    }
}

/// Raw Win32 session probes extracted into a pure struct so all lock/Session-0
/// decision paths can be unit-tested deterministically.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawSessionProbes {
    pub session_id: u32,
    /// `WTS_CONNECTSTATE_CLASS` raw integer (`0 == WTSActive`). `None` if query failed.
    pub wts_connect_state: Option<i32>,
    /// `WTSINFOEX_LEVEL1_W::SessionFlags` (`0 == LOCK`, `1 == UNLOCK`). `None` if unavailable.
    pub wts_session_flags: Option<i32>,
    /// Result of `OpenInputDesktop(0, false, DESKTOP_READOBJECTS)` + `UOI_NAME`.
    pub input_desktop: Result<String, String>,
}

const WTS_STATE_ACTIVE: i32 = 0;
const WTS_FLAG_LOCKED: i32 = 0;

/// Pure decision logic for locked-PC / interactive desktop availability.
pub fn evaluate_session_state(probes: &RawSessionProbes) -> DesktopSessionState {
    // §1.1: Session 0 is non-interactive (services) — UIA, SendInput, and capture fail there.
    if probes.session_id == 0 {
        return DesktopSessionState::locked(0, false, "session_0_noninteractive");
    }

    if matches!(probes.wts_connect_state, Some(state) if state != WTS_STATE_ACTIVE) {
        let state = probes.wts_connect_state.unwrap_or_default();
        return DesktopSessionState::locked(
            probes.session_id,
            false,
            format!("wts_connect_state_not_active({state})"),
        );
    }

    if probes.wts_session_flags == Some(WTS_FLAG_LOCKED) {
        return DesktopSessionState::locked(probes.session_id, true, "wts_session_locked");
    }

    match &probes.input_desktop {
        Err(err) => DesktopSessionState::locked(
            probes.session_id,
            true,
            format!("open_input_desktop_failed: {err}"),
        ),
        Ok(desktop_name) => {
            let lower = desktop_name.trim().to_ascii_lowercase();
            if lower == "winlogon" || lower == "screen-saver" || lower == "disconnect" {
                DesktopSessionState::locked(
                    probes.session_id,
                    true,
                    format!("secure_or_locked_desktop({lower})"),
                )
            } else {
                DesktopSessionState::unlocked(probes.session_id)
            }
        }
    }
}

/// Checks live Windows session & interactive desktop availability.
pub fn check_session_state() -> DesktopSessionState {
    #[cfg(windows)]
    {
        let probes = probe_windows_session();
        evaluate_session_state(&probes)
    }

    #[cfg(not(windows))]
    {
        DesktopSessionState::locked(0, false, "unsupported_os")
    }
}

#[cfg(windows)]
fn probe_windows_session() -> RawSessionProbes {
    use std::ffi::c_void;
    use windows::core::PWSTR;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::RemoteDesktop::{
        ProcessIdToSessionId, WTSConnectState, WTSFreeMemory, WTSQuerySessionInformationW,
        WTSSessionInfoEx, WTS_CONNECTSTATE_CLASS, WTS_CURRENT_SERVER_HANDLE, WTSINFOEXW,
    };
    use windows::Win32::System::StationsAndDesktops::{
        CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
        DESKTOP_READOBJECTS, UOI_NAME,
    };
    use windows::Win32::System::Threading::GetCurrentProcessId;

    struct WtsMemGuard(*mut c_void);
    impl Drop for WtsMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    WTSFreeMemory(self.0);
                }
            }
        }
    }

    unsafe fn query_wts_connect_state(session_id: u32) -> Option<i32> {
        let mut buf = PWSTR::null();
        let mut bytes: u32 = 0;
        let res = WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            session_id,
            WTSConnectState,
            &mut buf,
            &mut bytes,
        );
        if res.is_err() || buf.0.is_null() {
            return None;
        }
        let _guard = WtsMemGuard(buf.0 as *mut c_void);
        if (bytes as usize) < std::mem::size_of::<WTS_CONNECTSTATE_CLASS>() {
            return None;
        }
        Some((*(buf.0 as *const WTS_CONNECTSTATE_CLASS)).0)
    }

    unsafe fn query_wts_session_flags(session_id: u32) -> Option<i32> {
        let mut buf = PWSTR::null();
        let mut bytes: u32 = 0;
        let res = WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            session_id,
            WTSSessionInfoEx,
            &mut buf,
            &mut bytes,
        );
        if res.is_err() || buf.0.is_null() {
            return None;
        }
        let _guard = WtsMemGuard(buf.0 as *mut c_void);
        if (bytes as usize) < std::mem::size_of::<WTSINFOEXW>() {
            return None;
        }
        let info = &*(buf.0 as *const WTSINFOEXW);
        (info.Level == 1).then_some(info.Data.WTSInfoExLevel1.SessionFlags as i32)
    }

    unsafe fn query_input_desktop_name() -> Result<String, String> {
        let hdesk = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
            .map_err(|err| err.to_string())?;
        let mut name_buf = [0u16; 256];
        let mut needed: u32 = 0;
        let info_res = GetUserObjectInformationW(
            HANDLE(hdesk.0),
            UOI_NAME,
            Some(name_buf.as_mut_ptr() as *mut c_void),
            (name_buf.len() * std::mem::size_of::<u16>()) as u32,
            Some(&mut needed),
        );
        let _ = CloseDesktop(hdesk);
        if info_res.is_err() {
            // Desktop opened successfully, name query unavailable — assume interactive Default.
            return Ok("Default".to_string());
        }
        let len = name_buf
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(name_buf.len());
        Ok(String::from_utf16_lossy(&name_buf[..len]))
    }

    let mut session_id: u32 = 0;
    unsafe {
        let pid = GetCurrentProcessId();
        let _ = ProcessIdToSessionId(pid, &mut session_id);
    }

    let wts_connect_state = unsafe { query_wts_connect_state(session_id) };
    // WTSSessionInfoEx lock state (Windows 8/10/11: 0 = locked, 1 = unlocked).
    let wts_session_flags = unsafe { query_wts_session_flags(session_id) };
    let input_desktop = unsafe { query_input_desktop_name() };

    RawSessionProbes {
        session_id,
        wts_connect_state,
        wts_session_flags,
        input_desktop,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_unlocked_default_desktop() {
        let state = evaluate_session_state(&RawSessionProbes {
            session_id: 1,
            wts_connect_state: Some(0),
            wts_session_flags: Some(1),
            input_desktop: Ok("Default".to_string()),
        });
        assert!(state.unlocked);
        assert!(state.is_interactive);
        assert_eq!(state.session_id, 1);
        assert!(state.reason.is_none());
        assert!(state.message_hinglish.is_none());
    }

    #[test]
    fn refuses_session_zero() {
        let state = evaluate_session_state(&RawSessionProbes {
            session_id: 0,
            wts_connect_state: Some(0),
            wts_session_flags: Some(1),
            input_desktop: Ok("Default".to_string()),
        });
        assert!(!state.unlocked);
        assert!(!state.is_interactive);
        assert_eq!(
            state.message_hinglish.as_deref(),
            Some(LOCKED_PC_MESSAGE_HINGLISH)
        );
    }

    #[test]
    fn refuses_wts_locked_session() {
        let state = evaluate_session_state(&RawSessionProbes {
            session_id: 1,
            wts_connect_state: Some(0),
            wts_session_flags: Some(0),
            input_desktop: Ok("Default".to_string()),
        });
        assert!(!state.unlocked);
        assert_eq!(state.reason.as_deref(), Some("wts_session_locked"));
        assert_eq!(
            state.message_hinglish.as_deref(),
            Some(LOCKED_PC_MESSAGE_HINGLISH)
        );
    }

    #[test]
    fn refuses_disconnected_wts_session() {
        let state = evaluate_session_state(&RawSessionProbes {
            session_id: 2,
            wts_connect_state: Some(4),
            wts_session_flags: Some(1),
            input_desktop: Ok("Default".to_string()),
        });
        assert!(!state.unlocked);
        assert!(!state.is_interactive);
        assert_eq!(
            state.message_hinglish.as_deref(),
            Some(LOCKED_PC_MESSAGE_HINGLISH)
        );
    }

    #[test]
    fn refuses_winlogon_or_open_desktop_failure() {
        let winlogon = evaluate_session_state(&RawSessionProbes {
            session_id: 1,
            wts_connect_state: Some(0),
            wts_session_flags: None,
            input_desktop: Ok("Winlogon".to_string()),
        });
        assert!(!winlogon.unlocked);
        assert_eq!(
            winlogon.message_hinglish.as_deref(),
            Some(LOCKED_PC_MESSAGE_HINGLISH)
        );

        let denied = evaluate_session_state(&RawSessionProbes {
            session_id: 1,
            wts_connect_state: Some(0),
            wts_session_flags: None,
            input_desktop: Err("ERROR_ACCESS_DENIED".to_string()),
        });
        assert!(!denied.unlocked);
        assert_eq!(
            denied.message_hinglish.as_deref(),
            Some(LOCKED_PC_MESSAGE_HINGLISH)
        );
    }

    #[test]
    fn live_windows_session_probe_runs_without_panicking() {
        let state = check_session_state();
        if !state.unlocked {
            assert_eq!(
                state.message_hinglish.as_deref(),
                Some(LOCKED_PC_MESSAGE_HINGLISH)
            );
        }
    }
}
