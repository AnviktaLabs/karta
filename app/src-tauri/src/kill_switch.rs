//! Two-Stage Kill Switch (§1.3, §5.5).
//!
//! Stage 1 (Graceful): opens & signals Win32 named stop event (`Local\karta-stop-...`)
//! and sends best-effort `kill_switch.trigger` over the SID-verified pipe, then waits up
//! to `KILL_SWITCH_HARD_TIMEOUT_MS` (2,000 ms) for Core PID to exit cleanly.
//!
//! Stage 2 (Hard-Kill Fallback): if Core is still alive after 2,000 ms, calls
//! `TerminateProcess` on Core PID so Core's `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object
//! immediately terminates `llama-server`, `karta-native-host`, Edge, and all children with
//! zero orphan processes.

use crate::core_client::CoreClient;
use crate::pipe_security::validate_stop_event_name;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::time::Instant;

pub const KILL_SWITCH_HARD_TIMEOUT_MS: u64 = 2_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KillSwitchRequest {
    pub stop_event_name: String,
    pub pipe_name: String,
    pub source: String,
    pub reason: String,
    pub core_pid: Option<u32>,
    pub grace_timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KillSwitchReport {
    pub stage_reached: String,
    pub stop_event_signaled: bool,
    pub rpc_triggered: bool,
    pub graceful_exit: bool,
    pub hard_killed: bool,
    pub core_pid: Option<u32>,
    pub elapsed_ms: u64,
    pub source: String,
    pub reason: String,
    pub error: Option<String>,
}

/// Platform abstraction enabling both live Win32 integration tests and fast deterministic unit tests.
pub trait KillSwitchPlatform {
    fn signal_stop_event(&self, event_name: &str) -> Result<bool, String>;
    fn send_rpc_kill_switch(&self, pipe_name: &str, source: &str, reason: &str) -> Result<bool, String>;
    fn wait_for_process_exit(&self, pid: u32, timeout_ms: u64) -> Result<bool, String>;
    fn terminate_process(&self, pid: u32) -> Result<bool, String>;
}

fn make_report(
    req: &KillSwitchRequest,
    started: Instant,
    stage_reached: &str,
    stop_event_signaled: bool,
    rpc_triggered: bool,
    graceful_exit: bool,
    hard_killed: bool,
    core_pid: Option<u32>,
    error: Option<String>,
) -> KillSwitchReport {
    KillSwitchReport {
        stage_reached: stage_reached.to_string(),
        stop_event_signaled,
        rpc_triggered,
        graceful_exit,
        hard_killed,
        core_pid,
        elapsed_ms: started.elapsed().as_millis() as u64,
        source: req.source.clone(),
        reason: req.reason.clone(),
        error,
    }
}

fn signal_stop_event_stage<P: KillSwitchPlatform>(
    platform: &P,
    stop_event_name: &str,
    errors: &mut Vec<String>,
) -> bool {
    let valid_name = match validate_stop_event_name(stop_event_name) {
        Ok(name) => name,
        Err(err) => {
            errors.push(format!("stop_event_validation: {err}"));
            return false;
        }
    };
    match platform.signal_stop_event(&valid_name) {
        Ok(signaled) => signaled,
        Err(err) => {
            errors.push(format!("stop_event: {err}"));
            false
        }
    }
}

fn rpc_kill_stage<P: KillSwitchPlatform>(
    platform: &P,
    req: &KillSwitchRequest,
    errors: &mut Vec<String>,
) -> bool {
    match platform.send_rpc_kill_switch(&req.pipe_name, &req.source, &req.reason) {
        Ok(ok) => ok,
        Err(err) => {
            errors.push(format!("rpc: {err}"));
            false
        }
    }
}

fn hard_kill_stage<P: KillSwitchPlatform>(
    platform: &P,
    req: &KillSwitchRequest,
    pid: u32,
    started: Instant,
    stop_event_signaled: bool,
    rpc_triggered: bool,
    errors: &mut Vec<String>,
) -> KillSwitchReport {
    // Stage 2: Core still alive after grace window -> TerminateProcess so Core's
    // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE immediately reaps all child processes.
    match platform.terminate_process(pid) {
        Ok(true) => make_report(
            req,
            started,
            "stage2_hard_kill",
            stop_event_signaled,
            rpc_triggered,
            false,
            true,
            Some(pid),
            None,
        ),
        Ok(false) => make_report(
            req,
            started,
            "stage2_hard_kill",
            stop_event_signaled,
            rpc_triggered,
            false,
            false,
            Some(pid),
            Some("TerminateProcess returned false".to_string()),
        ),
        Err(err) => {
            errors.push(format!("hard_kill: {err}"));
            make_report(
                req,
                started,
                "stage2_hard_kill_failed",
                stop_event_signaled,
                rpc_triggered,
                false,
                false,
                Some(pid),
                Some(errors.join("; ")),
            )
        }
    }
}

/// Executes the two-stage kill switch protocol (§1.3).
pub fn execute_two_stage_kill_switch<P: KillSwitchPlatform>(
    platform: &P,
    req: &KillSwitchRequest,
) -> KillSwitchReport {
    let started = Instant::now();
    let mut errors: Vec<String> = Vec::new();

    // Stage 1a: Signal named Win32 stop event (`Local\karta-stop-...`).
    let stop_event_signaled = signal_stop_event_stage(platform, &req.stop_event_name, &mut errors);

    // Stage 1b: Best-effort JSON-RPC `kill_switch.trigger` over SID-verified pipe.
    let rpc_triggered = rpc_kill_stage(platform, req, &mut errors);

    // Stage 1c: If Core PID is known, wait up to `grace_timeout_ms` (default 2,000 ms).
    let Some(pid) = req.core_pid.filter(|&p| p > 0) else {
        let any_signal = stop_event_signaled || rpc_triggered;
        let error = if errors.is_empty() || any_signal {
            None
        } else {
            Some(errors.join("; "))
        };
        return make_report(
            req,
            started,
            "stage1_signaled_no_pid",
            stop_event_signaled,
            rpc_triggered,
            any_signal,
            false,
            None,
            error,
        );
    };

    match platform.wait_for_process_exit(pid, req.grace_timeout_ms) {
        Ok(true) => make_report(
            req,
            started,
            "stage1_graceful",
            stop_event_signaled,
            rpc_triggered,
            true,
            false,
            Some(pid),
            None,
        ),
        Ok(false) => hard_kill_stage(
            platform,
            req,
            pid,
            started,
            stop_event_signaled,
            rpc_triggered,
            &mut errors,
        ),
        Err(err) => {
            errors.push(format!("wait_exit: {err}"));
            // If waiting failed while PID may still be alive, attempt hard kill defensively.
            let hard_killed = platform.terminate_process(pid).unwrap_or(false);
            let stage = if hard_killed {
                "stage2_hard_kill"
            } else {
                "stage1_wait_failed"
            };
            let error = if hard_killed {
                None
            } else {
                Some(errors.join("; "))
            };
            make_report(
                req,
                started,
                stage,
                stop_event_signaled,
                rpc_triggered,
                false,
                hard_killed,
                Some(pid),
                error,
            )
        }
    }
}

pub struct WindowsKillSwitchPlatform;

impl KillSwitchPlatform for WindowsKillSwitchPlatform {
    #[cfg(windows)]
    fn signal_stop_event(&self, event_name: &str) -> Result<bool, String> {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_FILE_NOT_FOUND};
        use windows::Win32::System::Threading::{OpenEventW, SetEvent, EVENT_MODIFY_STATE};

        let wide: Vec<u16> = event_name.encode_utf16().chain(std::iter::once(0)).collect();
        let open_res = unsafe { OpenEventW(EVENT_MODIFY_STATE, false, PCWSTR(wide.as_ptr())) };
        let handle = match open_res {
            Ok(h) => h,
            Err(_) if unsafe { GetLastError() } == ERROR_FILE_NOT_FOUND => return Ok(false),
            Err(err) => return Err(format!("OpenEventW failed: {}", err.message())),
        };
        let res = unsafe { SetEvent(handle) };
        unsafe {
            let _ = CloseHandle(handle);
        }
        res.map(|()| true)
            .map_err(|e| format!("SetEvent failed: {}", e.message()))
    }

    #[cfg(not(windows))]
    fn signal_stop_event(&self, _event_name: &str) -> Result<bool, String> {
        Err("Win32 named events are only available on Windows".to_string())
    }

    fn send_rpc_kill_switch(
        &self,
        pipe_name: &str,
        source: &str,
        reason: &str,
    ) -> Result<bool, String> {
        let client = CoreClient::new(
            pipe_name.to_string(),
            crate::pipe_security::DEFAULT_STOP_EVENT_NAME.to_string(),
        );
        client
            .call(
                "kill_switch.trigger",
                Some(json!({
                    "source": source,
                    "reason": reason,
                    "shutdownDaemon": true,
                })),
            )
            .map(|_| true)
            .map_err(|e| e.to_string())
    }

    #[cfg(windows)]
    fn wait_for_process_exit(&self, pid: u32, timeout_ms: u64) -> Result<bool, String> {
        use windows::Win32::Foundation::{
            CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT,
        };
        use windows::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE,
        };

        if pid == 0 || pid == 4 || pid == std::process::id() {
            return Err("Refusing to wait on invalid, system (PID 4), or self PID".to_string());
        }

        let open_res = unsafe {
            OpenProcess(
                PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                false,
                pid,
            )
        };
        let handle = match open_res {
            Ok(h) => h,
            // Process already exited before we opened it.
            Err(_) if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER => return Ok(true),
            Err(err) => return Err(format!("OpenProcess(wait) failed: {}", err.message())),
        };

        let wait_ms = timeout_ms.min(u32::MAX as u64) as u32;
        let status = unsafe { WaitForSingleObject(handle, wait_ms) };
        unsafe {
            let _ = CloseHandle(handle);
        }
        if status == WAIT_OBJECT_0 {
            Ok(true)
        } else if status == WAIT_TIMEOUT {
            Ok(false)
        } else {
            Err(format!("WaitForSingleObject returned 0x{:08x}", status.0))
        }
    }

    #[cfg(not(windows))]
    fn wait_for_process_exit(&self, _pid: u32, _timeout_ms: u64) -> Result<bool, String> {
        Err("Process waiting is only supported on Windows".to_string())
    }

    #[cfg(windows)]
    fn terminate_process(&self, pid: u32) -> Result<bool, String> {
        use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER};
        use windows::Win32::System::Threading::{
            OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE,
        };

        if pid == 0 || pid == 4 || pid == std::process::id() {
            return Err("Refusing to terminate invalid, system (PID 4), or self PID".to_string());
        }

        let open_res = unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid) };
        let handle = match open_res {
            Ok(h) => h,
            // Already gone.
            Err(_) if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER => return Ok(true),
            Err(err) => return Err(format!("OpenProcess(terminate) failed: {}", err.message())),
        };

        let term_res = unsafe { TerminateProcess(handle, 1) };
        if term_res.is_ok() {
            unsafe {
                let _ = WaitForSingleObject(handle, 1_500);
            }
        }
        unsafe {
            let _ = CloseHandle(handle);
        }
        term_res
            .map(|()| true)
            .map_err(|e| format!("TerminateProcess failed: {}", e.message()))
    }

    #[cfg(not(windows))]
    fn terminate_process(&self, _pid: u32) -> Result<bool, String> {
        Err("TerminateProcess is only supported on Windows".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipe_security::{DEFAULT_CORE_PIPE_NAME, DEFAULT_STOP_EVENT_NAME};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

    struct MockPlatform {
        exits_gracefully: bool,
        event_signaled: AtomicBool,
        rpc_called: AtomicBool,
        waited_ms: AtomicU64,
        terminated: AtomicBool,
    }

    impl MockPlatform {
        fn new(exits_gracefully: bool) -> Self {
            Self {
                exits_gracefully,
                event_signaled: AtomicBool::new(false),
                rpc_called: AtomicBool::new(false),
                waited_ms: AtomicU64::new(0),
                terminated: AtomicBool::new(false),
            }
        }
    }

    impl KillSwitchPlatform for MockPlatform {
        fn signal_stop_event(&self, _event_name: &str) -> Result<bool, String> {
            self.event_signaled.store(true, Ordering::SeqCst);
            Ok(true)
        }

        fn send_rpc_kill_switch(
            &self,
            _pipe_name: &str,
            _source: &str,
            _reason: &str,
        ) -> Result<bool, String> {
            self.rpc_called.store(true, Ordering::SeqCst);
            Ok(true)
        }

        fn wait_for_process_exit(&self, _pid: u32, timeout_ms: u64) -> Result<bool, String> {
            self.waited_ms.store(timeout_ms, Ordering::SeqCst);
            Ok(self.exits_gracefully)
        }

        fn terminate_process(&self, _pid: u32) -> Result<bool, String> {
            self.terminated.store(true, Ordering::SeqCst);
            Ok(true)
        }
    }

    #[test]
    fn stage1_graceful_exit_skips_hard_kill() {
        let mock = MockPlatform::new(true);
        let req = KillSwitchRequest {
            stop_event_name: DEFAULT_STOP_EVENT_NAME.to_string(),
            pipe_name: DEFAULT_CORE_PIPE_NAME.to_string(),
            source: "hotkey".to_string(),
            reason: "Ctrl+Shift+K".to_string(),
            core_pid: Some(9999),
            grace_timeout_ms: KILL_SWITCH_HARD_TIMEOUT_MS,
        };
        let report = execute_two_stage_kill_switch(&mock, &req);
        assert_eq!(report.stage_reached, "stage1_graceful");
        assert!(report.stop_event_signaled);
        assert!(report.rpc_triggered);
        assert!(report.graceful_exit);
        assert!(!report.hard_killed);
        assert_eq!(mock.waited_ms.load(Ordering::SeqCst), 2_000);
        assert!(!mock.terminated.load(Ordering::SeqCst));
    }

    #[test]
    fn stage2_hard_kill_triggers_after_grace_timeout() {
        let mock = MockPlatform::new(false);
        let req = KillSwitchRequest {
            stop_event_name: DEFAULT_STOP_EVENT_NAME.to_string(),
            pipe_name: DEFAULT_CORE_PIPE_NAME.to_string(),
            source: "tauri".to_string(),
            reason: "Emergency Stop".to_string(),
            core_pid: Some(9999),
            grace_timeout_ms: KILL_SWITCH_HARD_TIMEOUT_MS,
        };
        let report = execute_two_stage_kill_switch(&mock, &req);
        assert_eq!(report.stage_reached, "stage2_hard_kill");
        assert!(report.stop_event_signaled);
        assert!(!report.graceful_exit);
        assert!(report.hard_killed);
        assert_eq!(mock.waited_ms.load(Ordering::SeqCst), 2_000);
        assert!(mock.terminated.load(Ordering::SeqCst));
    }

    #[cfg(windows)]
    #[test]
    fn live_windows_two_stage_kill_switch_signals_event_and_terminates_hung_process() {
        use crate::pipe_security::build_current_user_dacl_sd;
        use std::process::Command;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

        let event_name = format!(r"Local\karta-stop-test_{}", uuid::Uuid::new_v4().simple());
        let wide: Vec<u16> = event_name.encode_utf16().chain(std::iter::once(0)).collect();
        let sd = build_current_user_dacl_sd().expect("build SD");
        let sa = sd.security_attributes();

        let event_handle = unsafe { CreateEventW(Some(&sa), true, false, PCWSTR(wide.as_ptr())) }
            .expect("create stop event");

        // Spawn a real dummy child process that ignores the stop event so Stage 2 must hard-kill it.
        let mut child = Command::new("cmd.exe")
            .args(["/C", "ping -n 30 127.0.0.1 >nul"])
            .spawn()
            .expect("spawn dummy child");
        let child_pid = child.id();

        let platform = WindowsKillSwitchPlatform;
        let req = KillSwitchRequest {
            stop_event_name: event_name.clone(),
            pipe_name: format!(r"\\.\pipe\karta-core-nonexistent-{}", uuid::Uuid::new_v4()),
            source: "hotkey".to_string(),
            reason: "Unit test Stage 2 fallback".to_string(),
            core_pid: Some(child_pid),
            grace_timeout_ms: 150, // Shortened for fast unit test; production defaults to 2000ms.
        };

        let report = execute_two_stage_kill_switch(&platform, &req);
        assert!(report.stop_event_signaled, "stop event should be signaled");
        assert_eq!(report.stage_reached, "stage2_hard_kill");
        assert!(report.hard_killed, "hung process should be hard-killed");

        // Verify the Win32 stop event is actually signaled!
        let ev_state = unsafe { WaitForSingleObject(event_handle, 0) };
        assert_eq!(ev_state, WAIT_OBJECT_0);
        unsafe {
            let _ = CloseHandle(event_handle);
        }

        // Reap child and confirm it actually exited.
        let status = child.wait().expect("wait terminated child");
        assert!(!status.success() || status.code().is_some());
    }

    #[cfg(windows)]
    #[test]
    fn refuses_system_zero_and_self_pids() {
        let platform = WindowsKillSwitchPlatform;
        for forbidden in [0u32, 4u32, std::process::id()] {
            assert!(
                platform.wait_for_process_exit(forbidden, 10).is_err(),
                "wait_for_process_exit should reject PID {forbidden}"
            );
            assert!(
                platform.terminate_process(forbidden).is_err(),
                "terminate_process should reject PID {forbidden}"
            );
        }
    }
}
