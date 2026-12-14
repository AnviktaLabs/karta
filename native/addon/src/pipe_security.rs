//! Current-user SID DACL security helpers for Karta Windows Named Pipes (§1.2–1.3).
//!
//! Builds an explicit protected DACL (`D:P(A;;GA;;;<USER_SID>)`) granting access
//! ONLY to the current interactive user's SID (blocking `Everyone`,
//! `Authenticated Users`, and inherited ACEs) and verifies live named pipe
//! kernel DACLs via `GetNamedSecurityInfoW` / `GetSecurityInfo`.

use std::ffi::c_void;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PipeSecurityError {
    #[error("named pipe security is only supported on Windows")]
    UnsupportedPlatform,
    #[error("invalid pipe path '{0}': must start with '\\\\.\\pipe\\' and contain no NUL bytes")]
    InvalidPipePath(String),
    #[error("Win32 API '{api}' failed with error code {code}: {message}")]
    Win32 {
        api: &'static str,
        code: u32,
        message: String,
    },
}

/// Live kernel DACL verification result for a Windows Named Pipe.
#[derive(Debug, Clone)]
pub struct PipeDaclVerification {
    pub pipe_path: String,
    pub current_user_sid: String,
    pub allowed_sids: Vec<String>,
    pub current_user_only: bool,
    pub dacl_protected: bool,
    pub ace_count: u32,
    pub sddl: String,
    pub error: Option<String>,
}

/// RAII wrapper around a `LocalAlloc`'d self-relative Win32 `SECURITY_DESCRIPTOR`.
pub struct OwnedSecurityDescriptor {
    ptr: *mut c_void,
    sddl: String,
    user_sid: String,
}

// SAFETY: The self-relative SECURITY_DESCRIPTOR buffer is immutable after construction
// and freed exactly once in Drop via LocalFree.
unsafe impl Send for OwnedSecurityDescriptor {}
unsafe impl Sync for OwnedSecurityDescriptor {}

impl OwnedSecurityDescriptor {
    /// Raw `PSECURITY_DESCRIPTOR` pointer (`*mut c_void`) valid for the lifetime of `self`.
    pub fn as_ptr(&self) -> *mut c_void {
        self.ptr
    }

    /// The exact SDDL string used to build this descriptor (`D:P(A;;GA;;;<USER_SID>)`).
    pub fn sddl(&self) -> &str {
        &self.sddl
    }

    /// Current user SID string (`S-1-5-21-...`).
    pub fn user_sid(&self) -> &str {
        &self.user_sid
    }

    /// Builds a Win32 `SECURITY_ATTRIBUTES` referencing this descriptor.
    ///
    /// # Safety invariant
    /// The returned `SECURITY_ATTRIBUTES` contains a raw pointer into `self`;
    /// `self` must remain alive for as long as the `SECURITY_ATTRIBUTES` is used.
    #[cfg(windows)]
    pub fn security_attributes(&self) -> windows::Win32::Security::SECURITY_ATTRIBUTES {
        windows::Win32::Security::SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<windows::Win32::Security::SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.ptr,
            bInheritHandle: windows::Win32::Foundation::FALSE,
        }
    }
}

#[cfg(windows)]
impl Drop for OwnedSecurityDescriptor {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                let _ = windows::Win32::Foundation::LocalFree(
                    windows::Win32::Foundation::HLOCAL(self.ptr),
                );
            }
            self.ptr = std::ptr::null_mut();
        }
    }
}

/// Maximum accepted framed line size on a Karta named pipe (16 MiB).
pub const MAX_PIPE_MESSAGE_BYTES: usize = 16 * 1024 * 1024;

/// Event emitted by `SecureNamedPipeServer`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PipeServerEventKind {
    Connect,
    Message,
    Oversized,
    Disconnect,
}

impl PipeServerEventKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Connect => "connect",
            Self::Message => "message",
            Self::Oversized => "oversized",
            Self::Disconnect => "disconnect",
        }
    }
}

/// Framed event queued by `SecureNamedPipeServer` for consumption by Node.js or Rust.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PipeServerEvent {
    pub kind: PipeServerEventKind,
    pub conn_id: u32,
    pub payload: Option<String>,
}

/// Validates a Karta local named pipe path (`\\.\pipe\karta-...`).
pub fn validate_karta_pipe_path(pipe_path: &str) -> Result<(), PipeSecurityError> {
    let trimmed = pipe_path.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || !trimmed.starts_with(r"\\.\pipe\karta-")
    {
        return Err(PipeSecurityError::InvalidPipePath(pipe_path.to_string()));
    }
    let suffix = &trimmed[r"\\.\pipe\karta-".len()..];
    if suffix.is_empty()
        || suffix.len() > 128
        || suffix.contains("..")
        || !suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(PipeSecurityError::InvalidPipePath(pipe_path.to_string()));
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
pub(crate) struct HandleGuard(pub(crate) windows::Win32::Foundation::HANDLE);

// SAFETY: Win32 kernel HANDLEs are process-wide and safe to share/transfer across threads.
#[cfg(windows)]
unsafe impl Send for HandleGuard {}
#[cfg(windows)]
unsafe impl Sync for HandleGuard {}

#[cfg(windows)]
impl HandleGuard {
    pub(crate) fn raw(&self) -> windows::Win32::Foundation::HANDLE {
        self.0
    }
}

#[cfg(windows)]
impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid()
            && !self.0 .0.is_null()
            && self.0 != windows::Win32::Foundation::INVALID_HANDLE_VALUE
        {
            unsafe {
                let _ = windows::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

/// Returns the SDDL string granting GENERIC_ALL strictly to the current user SID.
pub fn current_user_dacl_sddl() -> Result<String, PipeSecurityError> {
    let sid = current_user_sid_string()?;
    Ok(format!("D:P(A;;GA;;;{sid})"))
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::collections::{HashMap, VecDeque};
    use std::mem::size_of;
    use std::ptr::{addr_of, null_mut};
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::Duration;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA,
        ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED, ERROR_SUCCESS, HANDLE, HLOCAL,
        INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WIN32_ERROR,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertSidToStringSidW,
        ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW,
        GetSecurityInfo, SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
        SE_KERNEL_OBJECT, SE_OBJECT_TYPE,
    };
    use windows::Win32::Security::{
        AclSizeInformation, GetAce, GetAclInformation, GetSecurityDescriptorControl,
        GetSecurityDescriptorDacl, GetTokenInformation, IsValidSid, TokenUser, ACCESS_ALLOWED_ACE,
        ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
        SECURITY_DESCRIPTOR_CONTROL, SE_DACL_PROTECTED, TOKEN_QUERY, TOKEN_USER,
    };
    use windows::Win32::Storage::FileSystem::{
        ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED,
        PIPE_ACCESS_DUPLEX,
    };
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };
    use windows::Win32::System::Threading::{
        CreateEventW, GetCurrentProcess, OpenProcessToken, ResetEvent, SetEvent,
        WaitForMultipleObjects, INFINITE,
    };
    use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

    const ACCESS_ALLOWED_ACE_TYPE_VAL: u8 = 0;

    struct LocalMemGuard(*mut c_void);
    impl Drop for LocalMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = LocalFree(HLOCAL(self.0));
                }
            }
        }
    }

    fn win32_err(api: &'static str, code: WIN32_ERROR) -> PipeSecurityError {
        PipeSecurityError::Win32 {
            api,
            code: code.0,
            message: windows::core::Error::from(code).message(),
        }
    }

    fn last_err(api: &'static str) -> PipeSecurityError {
        let err = unsafe { GetLastError() };
        win32_err(api, err)
    }

    fn psid_to_string(sid: PSID) -> Result<String, PipeSecurityError> {
        unsafe {
            if !IsValidSid(sid).as_bool() {
                return Err(PipeSecurityError::Win32 {
                    api: "IsValidSid",
                    code: 1337,
                    message: "Invalid SID returned by Windows security API".to_string(),
                });
            }
            let mut str_ptr = PWSTR::null();
            ConvertSidToStringSidW(sid, &mut str_ptr)
                .map_err(|_| last_err("ConvertSidToStringSidW"))?;
            let _guard = LocalMemGuard(str_ptr.0 as *mut c_void);
            str_ptr.to_string().map_err(|e| PipeSecurityError::Win32 {
                api: "ConvertSidToStringSidW(UTF-16)",
                code: 0,
                message: e.to_string(),
            })
        }
    }

    pub fn current_user_sid_string() -> Result<String, PipeSecurityError> {
        unsafe {
            let mut token = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)
                .map_err(|_| last_err("OpenProcessToken"))?;
            let _token_guard = HandleGuard(token);

            let mut needed: u32 = 0;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
            if needed == 0 {
                return Err(last_err("GetTokenInformation(size)"));
            }

            let mut buf = vec![0u8; needed as usize];
            GetTokenInformation(
                token,
                TokenUser,
                Some(buf.as_mut_ptr() as *mut c_void),
                needed,
                &mut needed,
            )
            .map_err(|_| last_err("GetTokenInformation(TokenUser)"))?;

            let token_user = &*(buf.as_ptr() as *const TOKEN_USER);
            psid_to_string(token_user.User.Sid)
        }
    }

    pub fn build_current_user_dacl_sd() -> Result<OwnedSecurityDescriptor, PipeSecurityError> {
        let sid = current_user_sid_string()?;
        let sddl = format!("D:P(A;;GA;;;{sid})");
        let wide_sddl = to_wide_null(&sddl);

        unsafe {
            let mut sd = PSECURITY_DESCRIPTOR::default();
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(wide_sddl.as_ptr()),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
            .map_err(|_| last_err("ConvertStringSecurityDescriptorToSecurityDescriptorW"))?;

            if sd.0.is_null() {
                return Err(PipeSecurityError::Win32 {
                    api: "ConvertStringSecurityDescriptorToSecurityDescriptorW",
                    code: 0,
                    message: "Returned null security descriptor".to_string(),
                });
            }

            Ok(OwnedSecurityDescriptor {
                ptr: sd.0,
                sddl,
                user_sid: sid,
            })
        }
    }

    unsafe fn inspect_security_descriptor(
        p_sd: PSECURITY_DESCRIPTOR,
        p_dacl_hint: *mut ACL,
        pipe_path: &str,
        current_sid: String,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        let mut control_raw: u16 = 0;
        let mut revision: u32 = 0;
        GetSecurityDescriptorControl(p_sd, &mut control_raw, &mut revision)
            .map_err(|_| last_err("GetSecurityDescriptorControl"))?;
        let control = SECURITY_DESCRIPTOR_CONTROL(control_raw);
        let dacl_protected = (control & SE_DACL_PROTECTED) == SE_DACL_PROTECTED;

        let mut sddl_ptr = PWSTR::null();
        let sddl = if ConvertSecurityDescriptorToStringSecurityDescriptorW(
            p_sd,
            SDDL_REVISION_1,
            DACL_SECURITY_INFORMATION,
            &mut sddl_ptr,
            None,
        )
        .is_ok()
            && !sddl_ptr.0.is_null()
        {
            let _sddl_guard = LocalMemGuard(sddl_ptr.0 as *mut c_void);
            sddl_ptr.to_string().unwrap_or_default()
        } else {
            String::new()
        };

        let mut dacl_present = windows::Win32::Foundation::BOOL::default();
        let mut dacl_defaulted = windows::Win32::Foundation::BOOL::default();
        let mut sd_dacl: *mut ACL = null_mut();
        GetSecurityDescriptorDacl(p_sd, &mut dacl_present, &mut sd_dacl, &mut dacl_defaulted)
            .map_err(|_| last_err("GetSecurityDescriptorDacl"))?;

        let effective_dacl = if !sd_dacl.is_null() {
            sd_dacl
        } else {
            p_dacl_hint
        };

        if !dacl_present.as_bool() || effective_dacl.is_null() {
            return Ok(PipeDaclVerification {
                pipe_path: pipe_path.to_string(),
                current_user_sid: current_sid,
                allowed_sids: Vec::new(),
                current_user_only: false,
                dacl_protected,
                ace_count: 0,
                sddl,
                error: Some(
                    "Named pipe has a NULL or missing DACL (grants access to Everyone)".to_string(),
                ),
            });
        }

        let mut size_info = ACL_SIZE_INFORMATION::default();
        GetAclInformation(
            effective_dacl,
            &mut size_info as *mut ACL_SIZE_INFORMATION as *mut c_void,
            size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
        .map_err(|_| last_err("GetAclInformation"))?;

        let ace_count = size_info.AceCount;
        let mut allowed_sids = Vec::with_capacity(ace_count as usize);
        let mut unexpected_ace_types = Vec::new();

        for i in 0..ace_count {
            let mut ace_ptr: *mut c_void = null_mut();
            GetAce(effective_dacl, i, &mut ace_ptr).map_err(|_| last_err("GetAce"))?;
            if ace_ptr.is_null() {
                continue;
            }
            let header = &*(ace_ptr as *const ACE_HEADER);
            if header.AceType == ACCESS_ALLOWED_ACE_TYPE_VAL {
                let ace = ace_ptr as *const ACCESS_ALLOWED_ACE;
                let sid = PSID(addr_of!((*ace).SidStart) as *mut c_void);
                let sid_str = psid_to_string(sid)?;
                allowed_sids.push(sid_str);
            } else {
                unexpected_ace_types.push(header.AceType);
            }
        }

        let mut problems = Vec::new();
        if !dacl_protected {
            problems.push("DACL is not protected (SE_DACL_PROTECTED missing)".to_string());
        }
        if !unexpected_ace_types.is_empty() {
            problems.push(format!(
                "Unexpected non-allow ACE types present: {:?}",
                unexpected_ace_types
            ));
        }
        if ace_count != 1 || allowed_sids.len() != 1 {
            problems.push(format!(
                "Expected exactly 1 ACE for current user SID, found {} ACE(s): {:?}",
                ace_count, allowed_sids
            ));
        } else if !allowed_sids[0].eq_ignore_ascii_case(&current_sid) {
            problems.push(format!(
                "Allowed SID '{}' does not match current user SID '{}'",
                allowed_sids[0], current_sid
            ));
        }

        let current_user_only = problems.is_empty();
        let error = if problems.is_empty() {
            None
        } else {
            Some(problems.join("; "))
        };

        Ok(PipeDaclVerification {
            pipe_path: pipe_path.to_string(),
            current_user_sid: current_sid,
            allowed_sids,
            current_user_only,
            dacl_protected,
            ace_count,
            sddl,
            error,
        })
    }

    fn verify_object_dacl_by_raw_handle(
        raw_handle: isize,
        object_type: SE_OBJECT_TYPE,
        api_label: &'static str,
        invalid_msg: &'static str,
        object_name: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        if raw_handle == 0 || raw_handle == -1 {
            return Err(PipeSecurityError::Win32 {
                api: api_label,
                code: 6,
                message: invalid_msg.to_string(),
            });
        }
        let current_sid = current_user_sid_string()?;
        unsafe {
            let mut p_dacl: *mut ACL = null_mut();
            let mut p_sd = PSECURITY_DESCRIPTOR::default();
            let status = GetSecurityInfo(
                HANDLE(raw_handle as *mut c_void),
                object_type,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(&mut p_dacl),
                None,
                Some(&mut p_sd),
            );
            if status != ERROR_SUCCESS {
                return Err(win32_err(api_label, status));
            }
            let _sd_guard = LocalMemGuard(p_sd.0);
            inspect_security_descriptor(p_sd, p_dacl, object_name.trim(), current_sid)
        }
    }

    pub fn verify_pipe_dacl_by_raw_handle(
        raw_handle: isize,
        pipe_path: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        verify_object_dacl_by_raw_handle(
            raw_handle,
            SE_FILE_OBJECT,
            "GetSecurityInfo",
            "Invalid pipe handle",
            pipe_path,
        )
    }

    pub fn verify_kernel_object_dacl_by_raw_handle(
        raw_handle: isize,
        object_name: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        verify_object_dacl_by_raw_handle(
            raw_handle,
            SE_KERNEL_OBJECT,
            "GetSecurityInfo(SE_KERNEL_OBJECT)",
            "Invalid kernel object handle",
            object_name,
        )
    }

    fn validate_pipe_prefix(pipe_path: &str) -> Result<&str, PipeSecurityError> {
        let trimmed = pipe_path.trim();
        if trimmed.is_empty()
            || trimmed.contains('\0')
            || !trimmed.to_ascii_lowercase().starts_with(r"\\.\pipe\")
            || trimmed.len() <= r"\\.\pipe\".len()
        {
            return Err(PipeSecurityError::InvalidPipePath(pipe_path.to_string()));
        }
        Ok(trimmed)
    }

    pub fn verify_pipe_dacl_is_current_user_only(
        pipe_path: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        let trimmed = validate_pipe_prefix(pipe_path)?;
        let current_sid = current_user_sid_string()?;
        let wide_path = to_wide_null(trimmed);

        unsafe {
            let mut p_dacl: *mut ACL = null_mut();
            let mut p_sd = PSECURITY_DESCRIPTOR::default();

            let status = GetNamedSecurityInfoW(
                PCWSTR(wide_path.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(&mut p_dacl),
                None,
                &mut p_sd,
            );

            if status != ERROR_SUCCESS {
                return Err(win32_err("GetNamedSecurityInfoW", status));
            }
            let _sd_guard = LocalMemGuard(p_sd.0);
            inspect_security_descriptor(p_sd, p_dacl, trimmed, current_sid)
        }
    }

    /// Applies a protected current-user-only SID DACL (`D:P(A;;GA;;;<USER_SID>)`)
    /// to an existing Windows named pipe via `SetNamedSecurityInfoW`, then verifies
    /// the live kernel DACL.
    pub fn set_pipe_dacl_current_user_only(
        pipe_path: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        let trimmed = validate_pipe_prefix(pipe_path)?;

        let sd = build_current_user_dacl_sd()?;
        let mut wide_path = to_wide_null(trimmed);

        unsafe {
            let mut dacl_present = windows::Win32::Foundation::BOOL::default();
            let mut dacl_defaulted = windows::Win32::Foundation::BOOL::default();
            let mut p_dacl: *mut ACL = null_mut();
            GetSecurityDescriptorDacl(
                PSECURITY_DESCRIPTOR(sd.as_ptr()),
                &mut dacl_present,
                &mut p_dacl,
                &mut dacl_defaulted,
            )
            .map_err(|_| last_err("GetSecurityDescriptorDacl"))?;

            if !dacl_present.as_bool() || p_dacl.is_null() {
                return Err(PipeSecurityError::Win32 {
                    api: "GetSecurityDescriptorDacl",
                    code: 0,
                    message: "Constructed security descriptor missing DACL".to_string(),
                });
            }

            let status = SetNamedSecurityInfoW(
                PWSTR(wide_path.as_mut_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(p_dacl),
                None,
            );
            if status != ERROR_SUCCESS {
                return Err(win32_err("SetNamedSecurityInfoW", status));
            }
        }

        verify_pipe_dacl_is_current_user_only(trimmed)
    }

    // ------------------------------------------------------------------------
    // Secure Multi-Client Win32 Named Pipe Server (§1.3)
    // ------------------------------------------------------------------------

    const PIPE_BUFFER_BYTES: u32 = 65_536;

    struct PipeQueueState {
        events: VecDeque<PipeServerEvent>,
        closed: bool,
    }

    struct ClientConn {
        handle: HANDLE,
        write_lock: Mutex<HandleGuard>,
    }

    // SAFETY: Overlapped Win32 pipe HANDLEs support concurrent ReadFile + serialized WriteFile.
    unsafe impl Send for ClientConn {}
    unsafe impl Sync for ClientConn {}

    impl ClientConn {
        fn new(handle: HANDLE) -> Result<Self, PipeSecurityError> {
            let write_ev = unsafe {
                CreateEventW(None, true, false, PCWSTR::null())
                    .map_err(|_| last_err("CreateEventW(write)"))?
            };
            Ok(Self {
                handle,
                write_lock: Mutex::new(HandleGuard(write_ev)),
            })
        }

        fn write_chunk_overlapped(
            &self,
            chunk: &[u8],
            write_ev: HANDLE,
            shutdown_ev: HANDLE,
        ) -> Result<Option<usize>, PipeSecurityError> {
            unsafe {
                let _ = ResetEvent(write_ev);
            }
            let mut ov = OVERLAPPED::default();
            ov.hEvent = write_ev;

            let write_res = unsafe { WriteFile(self.handle, Some(chunk), None, Some(&mut ov)) };
            if write_res.is_ok() {
                let mut n: u32 = 0;
                let got = unsafe { GetOverlappedResult(self.handle, &ov, &mut n, false) };
                return Ok(got.is_ok().then_some(n as usize));
            }

            let err = unsafe { GetLastError() };
            if err == ERROR_BROKEN_PIPE || err == ERROR_NO_DATA || err == ERROR_PIPE_NOT_CONNECTED {
                return Ok(None);
            }
            if err != ERROR_IO_PENDING {
                return Err(win32_err("WriteFile(pipe)", err));
            }

            let handles = [write_ev, shutdown_ev];
            let wait = unsafe { WaitForMultipleObjects(&handles, false, 5_000) };
            if wait != WAIT_OBJECT_0 {
                unsafe {
                    let _ = CancelIoEx(self.handle, Some(&ov));
                    let mut n: u32 = 0;
                    let _ = GetOverlappedResult(self.handle, &ov, &mut n, true);
                }
                return Ok(None);
            }

            let mut n: u32 = 0;
            let got = unsafe { GetOverlappedResult(self.handle, &ov, &mut n, false) };
            Ok(got.is_ok().then_some(n as usize))
        }

        fn write_all_overlapped(
            &self,
            data: &[u8],
            shutdown_ev: HANDLE,
        ) -> Result<bool, PipeSecurityError> {
            if data.is_empty() {
                return Ok(true);
            }
            let write_ev_guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
            let write_ev = write_ev_guard.0;
            let mut offset = 0usize;

            while offset < data.len() {
                let Some(transferred) =
                    self.write_chunk_overlapped(&data[offset..], write_ev, shutdown_ev)?
                else {
                    return Ok(false);
                };
                if transferred == 0 {
                    return Ok(false);
                }
                offset += transferred;
            }
            Ok(true)
        }
    }

    impl Drop for ClientConn {
        fn drop(&mut self) {
            if !self.handle.is_invalid()
                && !self.handle.0.is_null()
                && self.handle != INVALID_HANDLE_VALUE
            {
                unsafe {
                    let _ = DisconnectNamedPipe(self.handle);
                    let _ = CloseHandle(self.handle);
                }
            }
        }
    }

    fn create_pipe_instance(
        wide_name: &[u16],
        sd: &OwnedSecurityDescriptor,
        first_instance: bool,
    ) -> Result<HANDLE, PipeSecurityError> {
        let sa = sd.security_attributes();
        let mut open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
        if first_instance {
            open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
        }
        let handle = unsafe {
            CreateNamedPipeW(
                PCWSTR(wide_name.as_ptr()),
                open_mode,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                PIPE_BUFFER_BYTES,
                PIPE_BUFFER_BYTES,
                0,
                Some(&sa),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_invalid() || handle.0.is_null() {
            return Err(last_err("CreateNamedPipeW"));
        }
        Ok(handle)
    }

    fn push_event(queue: &Arc<(Mutex<PipeQueueState>, Condvar)>, event: PipeServerEvent) {
        let (lock, cvar) = &**queue;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        if !state.closed {
            state.events.push_back(event);
            cvar.notify_all();
        }
    }

    fn read_pipe_chunk(
        handle: HANDLE,
        chunk: &mut [u8],
        read_ev: HANDLE,
        shutdown_ev: HANDLE,
    ) -> Option<usize> {
        unsafe {
            let _ = ResetEvent(read_ev);
        }
        let mut ov = OVERLAPPED::default();
        ov.hEvent = read_ev;

        if unsafe { ReadFile(handle, Some(chunk), None, Some(&mut ov)) }.is_ok() {
            let mut n: u32 = 0;
            return unsafe { GetOverlappedResult(handle, &ov, &mut n, false) }
                .ok()
                .map(|()| n as usize);
        }

        let err = unsafe { GetLastError() };
        if err != ERROR_IO_PENDING {
            return None;
        }

        let handles = [read_ev, shutdown_ev];
        let wait = unsafe { WaitForMultipleObjects(&handles, false, INFINITE) };
        if wait != WAIT_OBJECT_0 {
            unsafe {
                let _ = CancelIoEx(handle, Some(&ov));
                let mut n: u32 = 0;
                let _ = GetOverlappedResult(handle, &ov, &mut n, true);
            }
            return None;
        }

        let mut n: u32 = 0;
        unsafe { GetOverlappedResult(handle, &ov, &mut n, false) }
            .ok()
            .map(|()| n as usize)
    }

    fn process_pipe_bytes(
        bytes: &[u8],
        line_buf: &mut Vec<u8>,
        line_oversized: &mut bool,
        conn_id: u32,
        queue: &Arc<(Mutex<PipeQueueState>, Condvar)>,
    ) {
        for &b in bytes {
            if b != b'\n' {
                if !*line_oversized {
                    if line_buf.len() >= MAX_PIPE_MESSAGE_BYTES {
                        *line_oversized = true;
                        line_buf.clear();
                    } else {
                        line_buf.push(b);
                    }
                }
                continue;
            }

            if *line_oversized {
                push_event(
                    queue,
                    PipeServerEvent {
                        kind: PipeServerEventKind::Oversized,
                        conn_id,
                        payload: None,
                    },
                );
                *line_oversized = false;
                line_buf.clear();
                continue;
            }

            if line_buf.last() == Some(&b'\r') {
                line_buf.pop();
            }
            if !line_buf.is_empty() {
                let text = String::from_utf8_lossy(line_buf).into_owned();
                push_event(
                    queue,
                    PipeServerEvent {
                        kind: PipeServerEventKind::Message,
                        conn_id,
                        payload: Some(text),
                    },
                );
            }
            line_buf.clear();
        }
    }

    fn spawn_client_reader(
        conn_id: u32,
        conn: Arc<ClientConn>,
        clients: Arc<Mutex<HashMap<u32, Arc<ClientConn>>>>,
        queue: Arc<(Mutex<PipeQueueState>, Condvar)>,
        shutdown_ev: Arc<HandleGuard>,
        shutdown_flag: Arc<AtomicBool>,
    ) {
        std::thread::spawn(move || {
            let Ok(read_ev_raw) = (unsafe { CreateEventW(None, true, false, PCWSTR::null()) })
            else {
                let mut map = clients.lock().unwrap_or_else(|e| e.into_inner());
                map.remove(&conn_id);
                return;
            };
            let _read_ev_guard = HandleGuard(read_ev_raw);

            let mut chunk = [0u8; 8192];
            let mut line_buf: Vec<u8> = Vec::new();
            let mut line_oversized = false;

            while !shutdown_flag.load(Ordering::Acquire) {
                let Some(bytes_read) =
                    read_pipe_chunk(conn.handle, &mut chunk, read_ev_raw, shutdown_ev.0)
                else {
                    break;
                };
                if bytes_read == 0 {
                    break;
                }
                process_pipe_bytes(
                    &chunk[..bytes_read],
                    &mut line_buf,
                    &mut line_oversized,
                    conn_id,
                    &queue,
                );
            }

            {
                let mut map = clients.lock().unwrap_or_else(|e| e.into_inner());
                map.remove(&conn_id);
            }
            push_event(
                &queue,
                PipeServerEvent {
                    kind: PipeServerEventKind::Disconnect,
                    conn_id,
                    payload: None,
                },
            );
        });
    }

    enum ConnectOutcome {
        Connected,
        Retry,
        Shutdown,
    }

    fn connect_next_client(
        handle: HANDLE,
        connect_ev: HANDLE,
        shutdown_ev: HANDLE,
    ) -> ConnectOutcome {
        unsafe {
            let _ = ResetEvent(connect_ev);
        }
        let mut ov = OVERLAPPED::default();
        ov.hEvent = connect_ev;

        if unsafe { ConnectNamedPipe(handle, Some(&mut ov)) }.is_ok() {
            return ConnectOutcome::Connected;
        }

        let err = unsafe { GetLastError() };
        if err == ERROR_PIPE_CONNECTED {
            return ConnectOutcome::Connected;
        }
        if err != ERROR_IO_PENDING {
            return ConnectOutcome::Retry;
        }

        let handles = [connect_ev, shutdown_ev];
        let wait = unsafe { WaitForMultipleObjects(&handles, false, INFINITE) };
        if wait != WAIT_OBJECT_0 {
            unsafe {
                let _ = CancelIoEx(handle, Some(&ov));
                let mut transferred: u32 = 0;
                let _ = GetOverlappedResult(handle, &ov, &mut transferred, true);
            }
            return ConnectOutcome::Shutdown;
        }

        let mut transferred: u32 = 0;
        let ok = unsafe { GetOverlappedResult(handle, &ov, &mut transferred, false).is_ok() };
        if ok {
            ConnectOutcome::Connected
        } else {
            ConnectOutcome::Retry
        }
    }

    fn close_pipe_handles(current: Option<HANDLE>, pool: &mut VecDeque<HANDLE>) {
        unsafe {
            if let Some(h) = current {
                let _ = CloseHandle(h);
            }
            while let Some(h) = pool.pop_front() {
                let _ = CloseHandle(h);
            }
        }
    }

    const STANDBY_POOL_SIZE: usize = 4;

    fn run_accept_loop(
        initial_raw_usize: usize,
        initial_standby_raw: Vec<usize>,
        wide_name: Vec<u16>,
        sd: Arc<OwnedSecurityDescriptor>,
        clients: Arc<Mutex<HashMap<u32, Arc<ClientConn>>>>,
        queue: Arc<(Mutex<PipeQueueState>, Condvar)>,
        shutdown_ev: Arc<HandleGuard>,
        shutdown_flag: Arc<AtomicBool>,
    ) {
        let mut standby: VecDeque<HANDLE> = initial_standby_raw
            .into_iter()
            .map(|raw| HANDLE(raw as *mut c_void))
            .collect();
        let mut current_handle = HANDLE(initial_raw_usize as *mut c_void);

        let Ok(connect_ev_raw) = (unsafe { CreateEventW(None, true, false, PCWSTR::null()) }) else {
            close_pipe_handles(Some(current_handle), &mut standby);
            return;
        };
        let _connect_ev_guard = HandleGuard(connect_ev_raw);
        let next_conn_id = AtomicU32::new(1);

        loop {
            if shutdown_flag.load(Ordering::Acquire) {
                close_pipe_handles(Some(current_handle), &mut standby);
                break;
            }

            let connected = match connect_next_client(current_handle, connect_ev_raw, shutdown_ev.0)
            {
                ConnectOutcome::Connected => true,
                ConnectOutcome::Retry => false,
                ConnectOutcome::Shutdown => {
                    close_pipe_handles(Some(current_handle), &mut standby);
                    break;
                }
            };

            if shutdown_flag.load(Ordering::Acquire) {
                unsafe {
                    let _ = DisconnectNamedPipe(current_handle);
                }
                close_pipe_handles(Some(current_handle), &mut standby);
                break;
            }

            // Replenish the standby pool immediately before handing off current_handle.
            while standby.len() < STANDBY_POOL_SIZE {
                let Ok(h) = create_pipe_instance(&wide_name, &sd, false) else {
                    break;
                };
                standby.push_back(h);
            }

            if connected {
                if let Ok(conn) = ClientConn::new(current_handle) {
                    let conn_id = next_conn_id.fetch_add(1, Ordering::Relaxed);
                    let conn_arc = Arc::new(conn);
                    {
                        let mut map = clients.lock().unwrap_or_else(|e| e.into_inner());
                        map.insert(conn_id, Arc::clone(&conn_arc));
                    }
                    push_event(
                        &queue,
                        PipeServerEvent {
                            kind: PipeServerEventKind::Connect,
                            conn_id,
                            payload: None,
                        },
                    );
                    spawn_client_reader(
                        conn_id,
                        conn_arc,
                        Arc::clone(&clients),
                        Arc::clone(&queue),
                        Arc::clone(&shutdown_ev),
                        Arc::clone(&shutdown_flag),
                    );
                } else {
                    unsafe {
                        let _ = DisconnectNamedPipe(current_handle);
                        let _ = CloseHandle(current_handle);
                    }
                }
            } else {
                unsafe {
                    let _ = DisconnectNamedPipe(current_handle);
                    let _ = CloseHandle(current_handle);
                }
            }

            current_handle = match standby.pop_front() {
                Some(h) => h,
                None => match create_pipe_instance(&wide_name, &sd, false) {
                    Ok(h) => h,
                    Err(_) => break,
                },
            };
        }
    }

    /// Multi-client, overlapped Win32 named pipe server locked to the current user's SID
    /// (`D:P(A;;GA;;;<USER_SID>)`) with `PIPE_REJECT_REMOTE_CLIENTS` and
    /// `FILE_FLAG_FIRST_PIPE_INSTANCE`.
    pub struct SecureNamedPipeServer {
        pipe_path: String,
        clients: Arc<Mutex<HashMap<u32, Arc<ClientConn>>>>,
        queue: Arc<(Mutex<PipeQueueState>, Condvar)>,
        shutdown_ev: Arc<HandleGuard>,
        shutdown_flag: Arc<AtomicBool>,
        accept_thread: Mutex<Option<std::thread::JoinHandle<()>>>,
    }

    // SAFETY: All interior state is Arc/Mutex/Atomic synchronized.
    unsafe impl Send for SecureNamedPipeServer {}
    unsafe impl Sync for SecureNamedPipeServer {}

    impl SecureNamedPipeServer {
        /// Creates and starts listening on `pipe_path` (`\\.\pipe\karta-...`).
        pub fn start(pipe_path: &str) -> Result<Self, PipeSecurityError> {
            validate_karta_pipe_path(pipe_path)?;
            let trimmed = pipe_path.trim().to_string();
            let wide_name = to_wide_null(&trimmed);
            let sd = Arc::new(build_current_user_dacl_sd()?);

            // Create the initial pipe instance synchronously with FILE_FLAG_FIRST_PIPE_INSTANCE
            // plus a small standby pool so simultaneous DACL probes and concurrent clients
            // never encounter ERROR_PIPE_BUSY (231).
            let initial_handle = create_pipe_instance(&wide_name, &sd, true)?;
            let mut initial_standby_raw: Vec<usize> = Vec::with_capacity(STANDBY_POOL_SIZE);
            for _ in 0..STANDBY_POOL_SIZE {
                match create_pipe_instance(&wide_name, &sd, false) {
                    Ok(h) => initial_standby_raw.push(h.0 as usize),
                    Err(e) => {
                        unsafe {
                            let _ = CloseHandle(initial_handle);
                            for raw in initial_standby_raw {
                                let _ = CloseHandle(HANDLE(raw as *mut c_void));
                            }
                        }
                        return Err(e);
                    }
                }
            }

            let shutdown_ev_raw = unsafe {
                CreateEventW(None, true, false, PCWSTR::null())
                    .map_err(|_| last_err("CreateEventW(shutdown)"))?
            };
            let shutdown_ev = Arc::new(HandleGuard(shutdown_ev_raw));
            let shutdown_flag = Arc::new(AtomicBool::new(false));
            let clients: Arc<Mutex<HashMap<u32, Arc<ClientConn>>>> =
                Arc::new(Mutex::new(HashMap::new()));
            let queue = Arc::new((
                Mutex::new(PipeQueueState {
                    events: VecDeque::new(),
                    closed: false,
                }),
                Condvar::new(),
            ));

            let accept_clients = Arc::clone(&clients);
            let accept_queue = Arc::clone(&queue);
            let accept_shutdown_ev = Arc::clone(&shutdown_ev);
            let accept_shutdown_flag = Arc::clone(&shutdown_flag);
            let initial_raw_usize = initial_handle.0 as usize;

            let accept_thread = std::thread::spawn(move || {
                run_accept_loop(
                    initial_raw_usize,
                    initial_standby_raw,
                    wide_name,
                    sd,
                    accept_clients,
                    accept_queue,
                    accept_shutdown_ev,
                    accept_shutdown_flag,
                );
            });

            Ok(Self {
                pipe_path: trimmed,
                clients,
                queue,
                shutdown_ev,
                shutdown_flag,
                accept_thread: Mutex::new(Some(accept_thread)),
            })
        }

        pub fn pipe_path(&self) -> &str {
            &self.pipe_path
        }

        pub fn connected_client_count(&self) -> usize {
            let map = self.clients.lock().unwrap_or_else(|e| e.into_inner());
            map.len()
        }

        /// Drains all currently queued pipe server events without blocking.
        pub fn poll_events(&self) -> Vec<PipeServerEvent> {
            let (lock, _) = &*self.queue;
            let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
            state.events.drain(..).collect()
        }

        /// Blocks up to `timeout_ms` until at least one event arrives or the server closes.
        pub fn wait_events(&self, timeout_ms: u32) -> Vec<PipeServerEvent> {
            let (lock, cvar) = &*self.queue;
            let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
            if state.events.is_empty() && !state.closed && timeout_ms > 0 {
                let (guard, _) = cvar
                    .wait_timeout(state, Duration::from_millis(timeout_ms as u64))
                    .unwrap_or_else(|e| e.into_inner());
                state = guard;
            }
            state.events.drain(..).collect()
        }

        /// Sends a single newline-delimited UTF-8 payload to `conn_id`.
        pub fn send_line(&self, conn_id: u32, line: &str) -> Result<bool, PipeSecurityError> {
            let conn = {
                let map = self.clients.lock().unwrap_or_else(|e| e.into_inner());
                map.get(&conn_id).cloned()
            };
            let Some(conn) = conn else {
                return Ok(false);
            };
            let mut framed = Vec::with_capacity(line.len() + 1);
            framed.extend_from_slice(line.as_bytes());
            if !line.ends_with('\n') {
                framed.push(b'\n');
            }
            conn.write_all_overlapped(&framed, self.shutdown_ev.0)
        }

        /// Broadcasts a single newline-delimited UTF-8 payload to all connected clients.
        /// Returns the number of clients delivered to.
        pub fn broadcast_line(&self, line: &str) -> usize {
            let conns: Vec<Arc<ClientConn>> = {
                let map = self.clients.lock().unwrap_or_else(|e| e.into_inner());
                map.values().cloned().collect()
            };
            if conns.is_empty() {
                return 0;
            }
            let mut framed = Vec::with_capacity(line.len() + 1);
            framed.extend_from_slice(line.as_bytes());
            if !line.ends_with('\n') {
                framed.push(b'\n');
            }
            let mut sent = 0usize;
            for conn in conns {
                if matches!(conn.write_all_overlapped(&framed, self.shutdown_ev.0), Ok(true)) {
                    sent += 1;
                }
            }
            sent
        }

        /// Closes the pipe server cleanly, waking all pending waits and disconnecting clients.
        pub fn close(&self) -> bool {
            let was_open = !self.shutdown_flag.swap(true, Ordering::AcqRel);
            if !was_open {
                return false;
            }
            unsafe {
                let _ = SetEvent(self.shutdown_ev.0);
            }
            {
                let (lock, cvar) = &*self.queue;
                let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                state.closed = true;
                cvar.notify_all();
            }
            {
                let mut map = self.clients.lock().unwrap_or_else(|e| e.into_inner());
                map.clear();
            }
            let thread = self
                .accept_thread
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            if let Some(handle) = thread {
                let _ = handle.join();
            }
            true
        }
    }

    impl Drop for SecureNamedPipeServer {
        fn drop(&mut self) {
            self.close();
        }
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::*;

    pub fn current_user_sid_string() -> Result<String, PipeSecurityError> {
        Err(PipeSecurityError::UnsupportedPlatform)
    }

    pub fn build_current_user_dacl_sd() -> Result<OwnedSecurityDescriptor, PipeSecurityError> {
        Err(PipeSecurityError::UnsupportedPlatform)
    }

    pub fn verify_pipe_dacl_by_raw_handle(
        _raw_handle: isize,
        _pipe_path: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        Err(PipeSecurityError::UnsupportedPlatform)
    }

    pub fn verify_kernel_object_dacl_by_raw_handle(
        _raw_handle: isize,
        _object_name: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        Err(PipeSecurityError::UnsupportedPlatform)
    }

    pub fn verify_pipe_dacl_is_current_user_only(
        _pipe_path: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        Err(PipeSecurityError::UnsupportedPlatform)
    }

    pub fn set_pipe_dacl_current_user_only(
        _pipe_path: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        Err(PipeSecurityError::UnsupportedPlatform)
    }

    pub struct SecureNamedPipeServer;

    impl SecureNamedPipeServer {
        pub fn start(_pipe_path: &str) -> Result<Self, PipeSecurityError> {
            Err(PipeSecurityError::UnsupportedPlatform)
        }
        pub fn pipe_path(&self) -> &str {
            ""
        }
        pub fn connected_client_count(&self) -> usize {
            0
        }
        pub fn poll_events(&self) -> Vec<PipeServerEvent> {
            Vec::new()
        }
        pub fn wait_events(&self, _timeout_ms: u32) -> Vec<PipeServerEvent> {
            Vec::new()
        }
        pub fn send_line(&self, _conn_id: u32, _line: &str) -> Result<bool, PipeSecurityError> {
            Err(PipeSecurityError::UnsupportedPlatform)
        }
        pub fn broadcast_line(&self, _line: &str) -> usize {
            0
        }
        pub fn close(&self) -> bool {
            false
        }
    }
}

pub use win_impl::{
    build_current_user_dacl_sd, current_user_sid_string, set_pipe_dacl_current_user_only,
    verify_kernel_object_dacl_by_raw_handle, verify_pipe_dacl_by_raw_handle,
    verify_pipe_dacl_is_current_user_only, SecureNamedPipeServer,
};

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::ffi::c_void;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL, INVALID_HANDLE_VALUE};
    use windows::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_READ, FILE_GENERIC_WRITE, OPEN_EXISTING,
        PIPE_ACCESS_DUPLEX,
    };
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };

    struct TestHandle(HANDLE);
    impl Drop for TestHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() && !self.0 .0.is_null() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    #[test]
    fn current_user_sid_and_sddl_are_valid() {
        let sid = current_user_sid_string().expect("should query current user SID");
        assert!(sid.starts_with("S-1-"), "unexpected SID format: {sid}");
        let sd = build_current_user_dacl_sd().expect("should build current-user SD");
        assert!(!sd.as_ptr().is_null());
        assert_eq!(sd.user_sid(), sid);
        assert_eq!(sd.sddl(), format!("D:P(A;;GA;;;{sid})"));
    }

    #[test]
    fn verifies_live_named_pipe_dacl_by_path_and_by_connected_handles() {
        let pipe_name = format!(r"\\.\pipe\karta-dacl-test-{}", uuid::Uuid::new_v4());
        let wide: Vec<u16> = pipe_name.encode_utf16().chain(std::iter::once(0)).collect();
        let sd = build_current_user_dacl_sd().expect("build SD");
        let sa = sd.security_attributes();

        let server = unsafe {
            CreateNamedPipeW(
                PCWSTR(wide.as_ptr()),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                4096,
                4096,
                0,
                Some(&sa),
            )
        };
        assert_ne!(server, INVALID_HANDLE_VALUE, "CreateNamedPipeW failed");
        let _server_guard = TestHandle(server);

        // Verify live pipe kernel DACL by path via GetNamedSecurityInfoW while listening.
        let path_check =
            verify_pipe_dacl_is_current_user_only(&pipe_name).expect("path DACL verify");
        assert!(
            path_check.current_user_only,
            "expected current_user_only=true, got: {:?}",
            path_check
        );
        assert!(path_check.dacl_protected);
        assert_eq!(path_check.ace_count, 1);
        assert_eq!(path_check.allowed_sids, vec![sd.user_sid().to_string()]);
        // Windows maps GENERIC_ALL (GA) to FILE_ALL_ACCESS (FA) on NamedPipe kernel objects.
        assert!(
            path_check.sddl == format!("D:P(A;;FA;;;{})", sd.user_sid())
                || path_check.sddl == format!("D:P(A;;GA;;;{})", sd.user_sid()),
            "unexpected live kernel SDDL: {}",
            path_check.sddl
        );

        // Reset server instance after metadata open: DisconnectNamedPipe -> ConnectNamedPipe
        // puts the maxInstances=1 pipe back into LISTENING so the real client can connect!
        let srv_raw = server.0 as usize;
        unsafe {
            let _ = DisconnectNamedPipe(server);
        }
        let listen_thread = std::thread::spawn(move || unsafe {
            let h = HANDLE(srv_raw as *mut c_void);
            let _ = ConnectNamedPipe(h, None);
        });
        std::thread::sleep(std::time::Duration::from_millis(20));

        // Connect real client to the maxInstances=1 pipe and verify BOTH server & client
        //    handles directly via GetSecurityInfo without disturbing the active connection!
        let client = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                (FILE_GENERIC_READ | FILE_GENERIC_WRITE).0,
                Default::default(),
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
            .expect("client connect to maxInstances=1 pipe")
        };
        let _client_guard = TestHandle(client);
        let _ = listen_thread.join();

        let srv_check = verify_pipe_dacl_by_raw_handle(server.0 as isize, &pipe_name)
            .expect("server handle DACL verify");
        assert!(srv_check.current_user_only);
        assert!(srv_check.dacl_protected);
        assert_eq!(srv_check.allowed_sids, vec![sd.user_sid().to_string()]);

        let cli_check = verify_pipe_dacl_by_raw_handle(client.0 as isize, &pipe_name)
            .expect("client handle DACL verify");
        assert!(cli_check.current_user_only);
        assert!(cli_check.dacl_protected);
        assert_eq!(cli_check.allowed_sids, vec![sd.user_sid().to_string()]);
    }

    #[test]
    fn rejects_permissive_everyone_dacl() {
        let pipe_name = format!(r"\\.\pipe\karta-dacl-bad-{}", uuid::Uuid::new_v4());
        let wide_pipe: Vec<u16> = pipe_name.encode_utf16().chain(std::iter::once(0)).collect();
        let wide_sddl: Vec<u16> = "D:P(A;;GA;;;WD)" // WD = Everyone (S-1-1-0)
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();

        let mut sd = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(wide_sddl.as_ptr()),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
            .expect("build Everyone SD");
        }
        struct SdGuard(*mut c_void);
        impl Drop for SdGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe {
                        let _ = LocalFree(HLOCAL(self.0));
                    }
                }
            }
        }
        let _sd_guard = SdGuard(sd.0);

        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: windows::Win32::Foundation::FALSE,
        };
        let server = unsafe {
            CreateNamedPipeW(
                PCWSTR(wide_pipe.as_ptr()),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                4096,
                4096,
                0,
                Some(&sa),
            )
        };
        assert_ne!(server, INVALID_HANDLE_VALUE);
        let _server_guard = TestHandle(server);

        let check = verify_pipe_dacl_is_current_user_only(&pipe_name).expect("verify bad pipe");
        assert!(!check.current_user_only);
        assert!(check.allowed_sids.iter().any(|s| s == "S-1-1-0"));
        assert!(check.error.is_some());

        // Tightening a permissive multi-instance pipe via SetNamedSecurityInfoW locks it to current user only.
        let fix_pipe = format!(r"\\.\pipe\karta-dacl-fix-{}", uuid::Uuid::new_v4());
        let wide_fix: Vec<u16> = fix_pipe.encode_utf16().chain(std::iter::once(0)).collect();
        let fix_s1 = unsafe {
            CreateNamedPipeW(
                PCWSTR(wide_fix.as_ptr()),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                4,
                4096,
                4096,
                0,
                Some(&sa),
            )
        };
        let fix_s2 = unsafe {
            CreateNamedPipeW(
                PCWSTR(wide_fix.as_ptr()),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                4,
                4096,
                4096,
                0,
                Some(&sa),
            )
        };
        assert_ne!(fix_s1, INVALID_HANDLE_VALUE);
        assert_ne!(fix_s2, INVALID_HANDLE_VALUE);
        let _fix_g1 = TestHandle(fix_s1);
        let _fix_g2 = TestHandle(fix_s2);

        let fixed = set_pipe_dacl_current_user_only(&fix_pipe).expect("tighten pipe DACL");
        assert!(
            fixed.current_user_only,
            "expected tightened pipe to be current_user_only: {:?}",
            fixed
        );
        assert!(fixed.dacl_protected);
        assert_eq!(fixed.ace_count, 1);
    }

    #[test]
    fn secure_named_pipe_server_enforces_dacl_and_serves_concurrent_clients() {
        use std::fs::OpenOptions;
        use std::io::{BufRead, BufReader, Write};

        let pipe_name = format!(r"\\.\pipe\karta-core-ut-{}", uuid::Uuid::new_v4());
        let server = SecureNamedPipeServer::start(&pipe_name).expect("start secure pipe server");

        // Live kernel DACL verification passes immediately.
        let check =
            verify_pipe_dacl_is_current_user_only(&pipe_name).expect("verify live core pipe DACL");
        assert!(
            check.current_user_only,
            "core pipe DACL must be current-user-only: {:?}",
            check
        );
        assert!(check.dacl_protected);
        assert_eq!(check.ace_count, 1);

        // Connect TWO concurrent clients and exchange newline-delimited JSON-RPC frames.
        let mut c1 = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pipe_name)
            .expect("client 1 connect");
        let mut c2 = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pipe_name)
            .expect("client 2 connect");

        writeln!(c1, r#"{{"jsonrpc":"2.0","id":1,"method":"core.ping"}}"#).unwrap();
        c1.flush().unwrap();
        writeln!(c2, r#"{{"jsonrpc":"2.0","id":2,"method":"core.ping"}}"#).unwrap();
        c2.flush().unwrap();

        let mut received: Vec<(u32, String)> = Vec::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while received.len() < 2 && std::time::Instant::now() < deadline {
            for ev in server.wait_events(100) {
                if ev.kind == PipeServerEventKind::Message {
                    if let Some(payload) = ev.payload {
                        received.push((ev.conn_id, payload));
                    }
                }
            }
        }
        assert_eq!(received.len(), 2, "expected 2 client messages");

        for (conn_id, payload) in &received {
            let resp = format!(r#"{{"echo":{payload}}}"#);
            assert!(server.send_line(*conn_id, &resp).expect("send reply"));
        }

        // Broadcast a notification to both clients.
        let broadcasted =
            server.broadcast_line(r#"{"jsonrpc":"2.0","method":"core.event","params":{}}"#);
        assert_eq!(broadcasted, 2);

        let mut r1 = BufReader::new(c1);
        let mut r2 = BufReader::new(c2);
        let mut l1a = String::new();
        let mut l1b = String::new();
        let mut l2a = String::new();
        let mut l2b = String::new();
        r1.read_line(&mut l1a).unwrap();
        r1.read_line(&mut l1b).unwrap();
        r2.read_line(&mut l2a).unwrap();
        r2.read_line(&mut l2b).unwrap();

        assert!(l1a.contains("core.ping") || l1b.contains("core.ping"));
        assert!(l1a.contains("core.event") || l1b.contains("core.event"));
        assert!(l2a.contains("core.ping") || l2b.contains("core.ping"));
        assert!(l2a.contains("core.event") || l2b.contains("core.event"));

        drop(r1);
        drop(r2);
        assert!(server.close());
        assert!(!server.close());
    }
}
