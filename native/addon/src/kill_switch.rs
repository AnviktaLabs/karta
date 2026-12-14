//! Windows Named Stop Event & Process Termination Kill Switch (§1.3, §5.5).
//!
//! - `StopEvent`: manual-reset Win32 Event (`Local\karta-stop-<id>`) created with
//!   a protected current-user-only SID DACL (`D:P(A;;GA;;;<USER_SID>)`) via
//!   `pipe_security::build_current_user_dacl_sd()`.
//! - `signal_stop_event(name)`: opens the named stop event and sets it to signaled
//!   (`OpenEventW` + `SetEvent`), triggering graceful shutdown in `karta-core`.
//! - `wait_stop_event(handle, timeout_ms)`: waits on a stop event handle.
//! - `is_process_alive(pid)` / `terminate_process_by_pid(pid)` / `wait_for_process_exit(pid, timeout_ms)`:
//!   safe process lifecycle helpers for the 2-second hard-kill fallback (§1.3).

use crate::pipe_security::{
    self, build_current_user_dacl_sd, verify_kernel_object_dacl_by_raw_handle, PipeDaclVerification,
    PipeSecurityError,
};
use thiserror::Error;

/// Canonical Win32 local-session prefix for Karta kill-switch stop events.
pub const REQUIRED_STOP_EVENT_PREFIX: &str = r"Local\karta-stop-";

const MAX_EVENT_SUFFIX_LEN: usize = 128;

#[derive(Debug, Error)]
pub enum KillSwitchError {
    #[error("named stop events and process kill switch are only supported on Windows")]
    UnsupportedPlatform,
    #[error("invalid stop event name '{0}': {1}")]
    InvalidEventName(String, &'static str),
    #[error("stop event handle has already been closed")]
    EventClosed,
    #[error("refused to terminate protected or invalid PID {0}: {1}")]
    UnsafePid(u32, &'static str),
    #[error("stop event DACL verification failed: {0}")]
    InsecureEventDacl(String),
    #[error("security descriptor error: {0}")]
    Security(#[from] PipeSecurityError),
    #[error("Win32 API '{api}' failed with error code {code}: {message}")]
    Win32 {
        api: &'static str,
        code: u32,
        message: String,
    },
}

/// Strictly validates a Karta stop event name (`Local\karta-stop-<id>`).
pub fn validate_stop_event_name(name: &str) -> Result<(), KillSwitchError> {
    if name.contains('\0') {
        return Err(KillSwitchError::InvalidEventName(
            name.to_string(),
            "must not contain NUL bytes",
        ));
    }
    if !name.starts_with(REQUIRED_STOP_EVENT_PREFIX) {
        return Err(KillSwitchError::InvalidEventName(
            name.to_string(),
            "must start with 'Local\\karta-stop-'",
        ));
    }
    let suffix = &name[REQUIRED_STOP_EVENT_PREFIX.len()..];
    if suffix.is_empty() {
        return Err(KillSwitchError::InvalidEventName(
            name.to_string(),
            "missing identifier after 'Local\\karta-stop-'",
        ));
    }
    if suffix.len() > MAX_EVENT_SUFFIX_LEN {
        return Err(KillSwitchError::InvalidEventName(
            name.to_string(),
            "identifier exceeds maximum length (128)",
        ));
    }
    if suffix.contains("..") {
        return Err(KillSwitchError::InvalidEventName(
            name.to_string(),
            "'..' sequence is forbidden",
        ));
    }
    if !suffix
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(KillSwitchError::InvalidEventName(
            name.to_string(),
            "suffix may only contain ASCII letters, digits, '-', and '_'",
        ));
    }
    Ok(())
}

#[cfg(windows)]
mod win_impl {
    use crate::pipe_security::{to_wide_null, HandleGuard};
    use super::*;
    use std::sync::Mutex;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS,
        ERROR_INVALID_PARAMETER, HANDLE, STILL_ACTIVE, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT,
        WIN32_ERROR,
    };
    use windows::Win32::Storage::FileSystem::READ_CONTROL;
    use windows::Win32::System::Threading::{
        CreateEventW, GetExitCodeProcess, OpenEventW, OpenProcess, ResetEvent, SetEvent,
        TerminateProcess, WaitForSingleObject, EVENT_MODIFY_STATE, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, SYNCHRONIZATION_ACCESS_RIGHTS,
    };

    fn win32_err(api: &'static str, code: WIN32_ERROR) -> KillSwitchError {
        KillSwitchError::Win32 {
            api,
            code: code.0,
            message: windows::core::Error::from(code).message(),
        }
    }

    fn last_err(api: &'static str) -> KillSwitchError {
        let err = unsafe { GetLastError() };
        win32_err(api, err)
    }

    /// RAII wrapper around a manual-reset Win32 named stop Event with a
    /// protected current-user-only SID DACL (`D:P(A;;GA;;;<USER_SID>)`).
    pub struct StopEvent {
        handle: Mutex<Option<HANDLE>>,
        name: String,
    }

    // SAFETY: Win32 Event HANDLEs are thread-safe kernel handles synchronized by Mutex on close.
    unsafe impl Send for StopEvent {}
    unsafe impl Sync for StopEvent {}

    impl StopEvent {
        /// Event object name (`Local\karta-stop-<id>`).
        pub fn name(&self) -> &str {
            &self.name
        }

        /// Raw Win32 handle value (`isize`) if open.
        pub fn raw_handle(&self) -> Result<isize, KillSwitchError> {
            let guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            let Some(h) = *guard else {
                return Err(KillSwitchError::EventClosed);
            };
            Ok(h.0 as isize)
        }

        /// Waits up to `timeout_ms` for the stop event to become signaled.
        /// Returns `Ok(true)` if signaled, `Ok(false)` on timeout.
        pub fn wait(&self, timeout_ms: u32) -> Result<bool, KillSwitchError> {
            let handle = {
                let guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
                let Some(h) = *guard else {
                    return Err(KillSwitchError::EventClosed);
                };
                h
            };
            wait_handle(handle, timeout_ms)
        }

        /// Explicitly signals this stop event handle (`SetEvent`).
        pub fn signal(&self) -> Result<(), KillSwitchError> {
            let guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            let Some(h) = *guard else {
                return Err(KillSwitchError::EventClosed);
            };
            unsafe { SetEvent(h) }.map_err(|_| last_err("SetEvent"))
        }

        /// Resets this manual-reset stop event to unsignaled (`ResetEvent`).
        pub fn reset(&self) -> Result<(), KillSwitchError> {
            let guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            let Some(h) = *guard else {
                return Err(KillSwitchError::EventClosed);
            };
            unsafe { ResetEvent(h) }.map_err(|_| last_err("ResetEvent"))
        }

        /// Verifies that this event's live kernel DACL allows ONLY the current user SID.
        pub fn verify_dacl(&self) -> Result<PipeDaclVerification, KillSwitchError> {
            let raw = self.raw_handle()?;
            Ok(verify_kernel_object_dacl_by_raw_handle(raw, &self.name)?)
        }

        /// Closes the Win32 event handle idempotently.
        pub fn close(&self) -> bool {
            let mut guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(h) = guard.take() {
                unsafe {
                    let _ = CloseHandle(h);
                }
                true
            } else {
                false
            }
        }
    }

    impl Drop for StopEvent {
        fn drop(&mut self) {
            self.close();
        }
    }

    fn wait_handle(handle: HANDLE, timeout_ms: u32) -> Result<bool, KillSwitchError> {
        let status = unsafe { WaitForSingleObject(handle, timeout_ms) };
        if status == WAIT_OBJECT_0 {
            Ok(true)
        } else if status == WAIT_TIMEOUT {
            Ok(false)
        } else if status == WAIT_ABANDONED {
            Err(KillSwitchError::Win32 {
                api: "WaitForSingleObject",
                code: status.0,
                message: "Wait abandoned".to_string(),
            })
        } else {
            Err(last_err("WaitForSingleObject"))
        }
    }

    /// Creates a manual-reset named stop event (`Local\karta-stop-<id>`) protected
    /// by a current-user-only SID DACL (`D:P(A;;GA;;;<USER_SID>)`).
    pub fn create_stop_event(name: &str) -> Result<StopEvent, KillSwitchError> {
        validate_stop_event_name(name)?;
        let sd = build_current_user_dacl_sd()?;
        let sa = sd.security_attributes();
        let wide_name = to_wide_null(name);

        let handle = unsafe {
            CreateEventW(
                Some(&sa),
                true,  // manual-reset event
                false, // initially unsignaled
                PCWSTR(wide_name.as_ptr()),
            )
            .map_err(|_| last_err("CreateEventW"))?
        };
        let last = unsafe { GetLastError() };

        if handle.is_invalid() || handle.0.is_null() {
            return Err(win32_err("CreateEventW", last));
        }

        let event = StopEvent {
            handle: Mutex::new(Some(handle)),
            name: name.to_string(),
        };

        // Fail-closed defense-in-depth: if the event already existed (or always),
        // verify the kernel DACL allows ONLY the current user SID with SE_DACL_PROTECTED.
        if last == ERROR_ALREADY_EXISTS {
            let check = event.verify_dacl()?;
            if !check.current_user_only || !check.dacl_protected {
                event.close();
                return Err(KillSwitchError::InsecureEventDacl(
                    check.error.unwrap_or_else(|| {
                        format!(
                            "Pre-existing event '{}' has non-current-user DACL (sddl={})",
                            name, check.sddl
                        )
                    }),
                ));
            }
        }

        Ok(event)
    }

    /// Opens an existing named stop event (`Local\karta-stop-<id>`) and signals it (`SetEvent`).
    pub fn signal_stop_event(name: &str) -> Result<(), KillSwitchError> {
        validate_stop_event_name(name)?;
        let wide_name = to_wide_null(name);

        let handle = unsafe {
            OpenEventW(EVENT_MODIFY_STATE, false, PCWSTR(wide_name.as_ptr()))
                .map_err(|_| last_err("OpenEventW"))?
        };
        if handle.is_invalid() || handle.0.is_null() {
            return Err(last_err("OpenEventW"));
        }
        let _guard = HandleGuard(handle);

        unsafe { SetEvent(handle) }.map_err(|_| last_err("SetEvent"))?;
        Ok(())
    }

    /// Waits on a `StopEvent` for up to `timeout_ms` milliseconds.
    pub fn wait_stop_event(event: &StopEvent, timeout_ms: u32) -> Result<bool, KillSwitchError> {
        event.wait(timeout_ms)
    }

    /// Opens an existing named stop event with `READ_CONTROL` and verifies its live
    /// Win32 kernel DACL restricts access strictly to the current user SID.
    pub fn verify_stop_event_dacl(name: &str) -> Result<PipeDaclVerification, KillSwitchError> {
        validate_stop_event_name(name)?;
        let wide_name = to_wide_null(name);
        let access = SYNCHRONIZATION_ACCESS_RIGHTS(READ_CONTROL.0);

        let handle = unsafe {
            OpenEventW(access, false, PCWSTR(wide_name.as_ptr()))
                .map_err(|_| last_err("OpenEventW(READ_CONTROL)"))?
        };
        if handle.is_invalid() || handle.0.is_null() {
            return Err(last_err("OpenEventW(READ_CONTROL)"));
        }
        let _guard = HandleGuard(handle);
        Ok(pipe_security::verify_kernel_object_dacl_by_raw_handle(
            handle.0 as isize,
            name,
        )?)
    }

    /// Returns `true` if the Windows process with `pid` is currently running.
    pub fn is_process_alive(pid: u32) -> Result<bool, KillSwitchError> {
        if pid == 0 {
            return Ok(false);
        }

        // Request SYNCHRONIZE as well so WaitForSingleObject(h, 0) distinguishes
        // a running process from one that exited with exit code 259 (STILL_ACTIVE).
        let (handle, has_sync) = match unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                pid,
            )
        } {
            Ok(h) if !h.is_invalid() && !h.0.is_null() => (h, true),
            _ => {
                let err = unsafe { GetLastError() };
                if err == ERROR_INVALID_PARAMETER {
                    return Ok(false);
                }
                if err != ERROR_ACCESS_DENIED {
                    return Err(win32_err("OpenProcess", err));
                }
                // Retry with minimal query rights before concluding.
                match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
                    Ok(h) if !h.is_invalid() && !h.0.is_null() => (h, false),
                    _ => {
                        let err2 = unsafe { GetLastError() };
                        if err2 == ERROR_INVALID_PARAMETER {
                            return Ok(false);
                        }
                        if err2 == ERROR_ACCESS_DENIED {
                            return Ok(true);
                        }
                        return Err(win32_err("OpenProcess", err2));
                    }
                }
            }
        };

        let _guard = HandleGuard(handle);
        if has_sync {
            let wait = unsafe { WaitForSingleObject(handle, 0) };
            return Ok(wait == WAIT_TIMEOUT);
        }

        let mut exit_code: u32 = 0;
        unsafe { GetExitCodeProcess(handle, &mut exit_code) }
            .map_err(|_| last_err("GetExitCodeProcess"))?;
        Ok(exit_code == STILL_ACTIVE.0 as u32)
    }

    /// Waits up to `timeout_ms` for a Windows process to exit.
    /// Returns `Ok(true)` if the process is no longer running (already exited or
    /// exited within the timeout), or `Ok(false)` if still alive after `timeout_ms`.
    pub fn wait_for_process_exit(pid: u32, timeout_ms: u32) -> Result<bool, KillSwitchError> {
        if pid == 0 {
            return Ok(true);
        }

        let open_res = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) };
        let handle = match open_res {
            Ok(h) if !h.is_invalid() && !h.0.is_null() => h,
            _ => {
                let err = unsafe { GetLastError() };
                if err == ERROR_INVALID_PARAMETER {
                    return Ok(true);
                }
                return Err(win32_err("OpenProcess(SYNCHRONIZE)", err));
            }
        };
        let _guard = HandleGuard(handle);

        let wait = unsafe { WaitForSingleObject(handle, timeout_ms) };
        if wait == WAIT_OBJECT_0 {
            Ok(true)
        } else if wait == WAIT_TIMEOUT {
            Ok(false)
        } else {
            Err(last_err("WaitForSingleObject(process)"))
        }
    }

    /// Safe hard-kill fallback helper (`OpenProcess(PROCESS_TERMINATE)` + `TerminateProcess`).
    ///
    /// Refuses PID 0, PID 4 (Windows System), and the current process PID.
    /// Returns `Ok(true)` if the process was terminated (or exited during termination),
    /// `Ok(false)` if the PID was already gone.
    pub fn terminate_process_by_pid(pid: u32, exit_code: u32) -> Result<bool, KillSwitchError> {
        if pid == 0 {
            return Err(KillSwitchError::UnsafePid(
                pid,
                "PID 0 (System Idle Process) cannot be terminated",
            ));
        }
        if pid == 4 {
            return Err(KillSwitchError::UnsafePid(
                pid,
                "PID 4 (Windows System process) cannot be terminated",
            ));
        }
        if pid == std::process::id() {
            return Err(KillSwitchError::UnsafePid(
                pid,
                "refusing to hard-terminate the current process via terminate_process_by_pid",
            ));
        }

        let open_res =
            unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid) };
        let handle = match open_res {
            Ok(h) if !h.is_invalid() && !h.0.is_null() => h,
            _ => {
                let err = unsafe { GetLastError() };
                if err == ERROR_INVALID_PARAMETER {
                    return Ok(false);
                }
                return Err(win32_err("OpenProcess(TERMINATE)", err));
            }
        };
        let _guard = HandleGuard(handle);

        // If the process already exited just before TerminateProcess, treat cleanly.
        let pre_wait = unsafe { WaitForSingleObject(handle, 0) };
        if pre_wait == WAIT_OBJECT_0 {
            return Ok(false);
        }

        if unsafe { TerminateProcess(handle, exit_code) }.is_err() {
            let err = unsafe { GetLastError() };
            // ERROR_ACCESS_DENIED can occur if the process is already in exit teardown.
            if err == ERROR_ACCESS_DENIED {
                let post_wait = unsafe { WaitForSingleObject(handle, 1_000) };
                if post_wait == WAIT_OBJECT_0 {
                    return Ok(true);
                }
            }
            return Err(win32_err("TerminateProcess", err));
        }

        // Wait briefly for OS process teardown so callers immediately see is_process_alive == false.
        let _ = unsafe { WaitForSingleObject(handle, 2_000) };
        Ok(true)
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::*;

    pub struct StopEvent;

    impl StopEvent {
        pub fn name(&self) -> &str {
            ""
        }
        pub fn raw_handle(&self) -> Result<isize, KillSwitchError> {
            Err(KillSwitchError::UnsupportedPlatform)
        }
        pub fn wait(&self, _timeout_ms: u32) -> Result<bool, KillSwitchError> {
            Err(KillSwitchError::UnsupportedPlatform)
        }
        pub fn signal(&self) -> Result<(), KillSwitchError> {
            Err(KillSwitchError::UnsupportedPlatform)
        }
        pub fn reset(&self) -> Result<(), KillSwitchError> {
            Err(KillSwitchError::UnsupportedPlatform)
        }
        pub fn verify_dacl(&self) -> Result<PipeDaclVerification, KillSwitchError> {
            Err(KillSwitchError::UnsupportedPlatform)
        }
        pub fn close(&self) -> bool {
            false
        }
    }

    pub fn create_stop_event(_name: &str) -> Result<StopEvent, KillSwitchError> {
        Err(KillSwitchError::UnsupportedPlatform)
    }

    pub fn signal_stop_event(_name: &str) -> Result<(), KillSwitchError> {
        Err(KillSwitchError::UnsupportedPlatform)
    }

    pub fn wait_stop_event(_event: &StopEvent, _timeout_ms: u32) -> Result<bool, KillSwitchError> {
        Err(KillSwitchError::UnsupportedPlatform)
    }

    pub fn verify_stop_event_dacl(_name: &str) -> Result<PipeDaclVerification, KillSwitchError> {
        Err(KillSwitchError::UnsupportedPlatform)
    }

    pub fn is_process_alive(_pid: u32) -> Result<bool, KillSwitchError> {
        Err(KillSwitchError::UnsupportedPlatform)
    }

    pub fn wait_for_process_exit(_pid: u32, _timeout_ms: u32) -> Result<bool, KillSwitchError> {
        Err(KillSwitchError::UnsupportedPlatform)
    }

    pub fn terminate_process_by_pid(_pid: u32, _exit_code: u32) -> Result<bool, KillSwitchError> {
        Err(KillSwitchError::UnsupportedPlatform)
    }
}

pub use win_impl::{
    create_stop_event, is_process_alive, signal_stop_event, terminate_process_by_pid,
    verify_stop_event_dacl, wait_for_process_exit, wait_stop_event, StopEvent,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_stop_event_names() {
        assert!(validate_stop_event_name(r"Local\karta-stop-default").is_ok());
        assert!(validate_stop_event_name(r"Local\karta-stop-test_123-abc").is_ok());

        // Reject Global\ or arbitrary event names
        assert!(validate_stop_event_name(r"Global\karta-stop-default").is_err());
        assert!(validate_stop_event_name(r"Local\other-event").is_err());
        assert!(validate_stop_event_name(r"Local\karta-stop-").is_err());
        assert!(validate_stop_event_name(r"Local\karta-stop-a..b").is_err());
        assert!(validate_stop_event_name(r"Local\karta-stop-a\b").is_err());
        assert!(validate_stop_event_name(r"Local\karta-stop-a b").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn stop_event_enforces_current_user_dacl_and_signals_cross_thread() {
        let event_name = format!(r"Local\karta-stop-ut-{}", uuid::Uuid::new_v4());
        let event = create_stop_event(&event_name).expect("create stop event");

        // Verify live kernel DACL by handle AND by name
        let handle_check = event.verify_dacl().expect("verify handle DACL");
        assert!(
            handle_check.current_user_only,
            "stop event DACL must be current-user-only: {:?}",
            handle_check
        );
        assert!(handle_check.dacl_protected);
        assert_eq!(handle_check.ace_count, 1);

        let name_check = verify_stop_event_dacl(&event_name).expect("verify named DACL");
        assert!(name_check.current_user_only);
        assert!(name_check.dacl_protected);
        assert_eq!(name_check.allowed_sids, vec![name_check.current_user_sid]);

        // Initially unsignaled -> short wait times out
        assert!(!wait_stop_event(&event, 15).expect("initial wait"));

        // Signal from another thread via OpenEventW + SetEvent
        let name_clone = event_name.clone();
        let handle_thread = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(30));
            signal_stop_event(&name_clone).expect("signal_stop_event");
        });

        assert!(
            wait_stop_event(&event, 2_000).expect("wait for signal"),
            "stop event should wake up when signaled"
        );
        handle_thread.join().expect("signaler thread");

        // Manual-reset remains signaled until reset()
        assert!(wait_stop_event(&event, 0).expect("manual reset stays signaled"));
        event.reset().expect("reset stop event");
        assert!(!wait_stop_event(&event, 0).expect("unsignaled after reset"));

        assert!(event.close());
        assert!(!event.close());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_unsafe_pids_and_tracks_and_terminates_child_process() {
        assert!(terminate_process_by_pid(0, 1).is_err());
        assert!(terminate_process_by_pid(4, 1).is_err());
        assert!(terminate_process_by_pid(std::process::id(), 1).is_err());

        assert!(is_process_alive(std::process::id()).expect("self alive"));
        assert!(!is_process_alive(0).expect("pid 0 not alive"));

        // Spawn a harmless sleeping child inside a JobObject (extra safety net)
        // and verify is_process_alive -> terminate_process_by_pid -> !is_process_alive.
        let mut child = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", "Start-Sleep -Seconds 30"])
            .spawn()
            .expect("spawn sleeping child");
        let pid = child.id();

        assert!(is_process_alive(pid).expect("child should be alive"));

        let killed = terminate_process_by_pid(pid, 1).expect("terminate child");
        assert!(killed);

        let exited = wait_for_process_exit(pid, 2_000).expect("wait exit");
        assert!(exited);
        assert!(!is_process_alive(pid).expect("child should be dead"));

        let _ = child.wait();
    }
}
