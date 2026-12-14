//! Current-user SID DACL security & local-only pipe/event validation for Karta Tauri shell (§1.3).

use std::ffi::c_void;
use thiserror::Error;

pub const CORE_PIPE_PREFIX: &str = r"\\.\pipe\karta-core-";
pub const DEFAULT_CORE_PIPE_NAME: &str = r"\\.\pipe\karta-core-default";

pub const STOP_EVENT_PREFIX: &str = r"Local\karta-stop-";
pub const DEFAULT_STOP_EVENT_NAME: &str = r"Local\karta-stop-default";

#[derive(Debug, Error)]
pub enum PipeSecurityError {
    #[error("named pipe security is only supported on Windows")]
    UnsupportedPlatform,
    #[error("invalid or non-local pipe path '{0}': must be a local '\\\\.\\pipe\\...' path with no remote host or traversal")]
    InvalidPipePath(String),
    #[error("invalid stop event name '{0}': must start with 'Local\\karta-stop-'")]
    InvalidStopEventName(String),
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

/// Validates that a pipe path is strictly local (`\\.\pipe\<name>`) and rejects
/// remote UNC pipes (`\\server\pipe\...`), path traversal, and NUL bytes.
pub fn validate_local_pipe_path(pipe_path: &str) -> Result<String, PipeSecurityError> {
    let trimmed = pipe_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('/') || trimmed.contains("..")
    {
        return Err(PipeSecurityError::InvalidPipePath(pipe_path.to_string()));
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with(r"\\.\pipe\") || trimmed.len() <= r"\\.\pipe\".len() {
        return Err(PipeSecurityError::InvalidPipePath(pipe_path.to_string()));
    }
    let leaf = &trimmed[r"\\.\pipe\".len()..];
    if leaf.contains('\\') || leaf.is_empty() {
        return Err(PipeSecurityError::InvalidPipePath(pipe_path.to_string()));
    }
    Ok(trimmed.to_string())
}

/// Validates that a stop event name strictly uses the local session namespace `Local\karta-stop-<id>`.
pub fn validate_stop_event_name(name: &str) -> Result<String, PipeSecurityError> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || !trimmed.starts_with(STOP_EVENT_PREFIX) {
        return Err(PipeSecurityError::InvalidStopEventName(name.to_string()));
    }
    let suffix = &trimmed[STOP_EVENT_PREFIX.len()..];
    if suffix.is_empty()
        || suffix.len() > 64
        || !suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(PipeSecurityError::InvalidStopEventName(name.to_string()));
    }
    Ok(trimmed.to_string())
}

/// RAII wrapper around a `LocalAlloc`'d self-relative Win32 `SECURITY_DESCRIPTOR`.
pub struct OwnedSecurityDescriptor {
    ptr: *mut c_void,
    sddl: String,
    user_sid: String,
}

unsafe impl Send for OwnedSecurityDescriptor {}
unsafe impl Sync for OwnedSecurityDescriptor {}

impl OwnedSecurityDescriptor {
    pub fn as_ptr(&self) -> *mut c_void {
        self.ptr
    }

    pub fn sddl(&self) -> &str {
        &self.sddl
    }

    pub fn user_sid(&self) -> &str {
        &self.user_sid
    }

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

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::mem::size_of;
    use std::ptr::{addr_of, null_mut};
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_SUCCESS, HANDLE, HLOCAL, WIN32_ERROR,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertSidToStringSidW,
        ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW,
        GetSecurityInfo, SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows::Win32::Security::{
        AclSizeInformation, GetAce, GetAclInformation, GetSecurityDescriptorControl,
        GetSecurityDescriptorDacl, GetTokenInformation, IsValidSid, TokenUser, ACCESS_ALLOWED_ACE,
        ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        PSID, SECURITY_DESCRIPTOR_CONTROL, SE_DACL_PROTECTED, TOKEN_QUERY, TOKEN_USER,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const ACCESS_ALLOWED_ACE_TYPE_VAL: u8 = 0;

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() && !self.0 .0.is_null() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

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

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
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

    pub fn verify_pipe_handle_current_user_only(
        raw_handle: isize,
        pipe_path: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        if raw_handle == 0 || raw_handle == -1 {
            return Err(PipeSecurityError::Win32 {
                api: "GetSecurityInfo",
                code: 6,
                message: "Invalid pipe handle".to_string(),
            });
        }
        let current_sid = current_user_sid_string()?;
        unsafe {
            let mut p_dacl: *mut ACL = null_mut();
            let mut p_sd = PSECURITY_DESCRIPTOR::default();
            let status = GetSecurityInfo(
                HANDLE(raw_handle as *mut c_void),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(&mut p_dacl),
                None,
                Some(&mut p_sd),
            );
            if status != ERROR_SUCCESS {
                return Err(win32_err("GetSecurityInfo", status));
            }
            let _sd_guard = LocalMemGuard(p_sd.0);
            inspect_security_descriptor(p_sd, p_dacl, pipe_path.trim(), current_sid)
        }
    }

    pub fn verify_pipe_dacl_is_current_user_only(
        pipe_path: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        let validated = validate_local_pipe_path(pipe_path)?;
        let current_sid = current_user_sid_string()?;
        let wide_path = to_wide_null(&validated);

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
            inspect_security_descriptor(p_sd, p_dacl, &validated, current_sid)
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

    pub fn verify_pipe_handle_current_user_only(
        _raw_handle: isize,
        _pipe_path: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        Err(PipeSecurityError::UnsupportedPlatform)
    }

    pub fn verify_pipe_dacl_is_current_user_only(
        _pipe_path: &str,
    ) -> Result<PipeDaclVerification, PipeSecurityError> {
        Err(PipeSecurityError::UnsupportedPlatform)
    }
}

pub use win_impl::{
    build_current_user_dacl_sd, current_user_sid_string, verify_pipe_dacl_is_current_user_only,
    verify_pipe_handle_current_user_only,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_remote_and_malformed_pipes() {
        assert!(validate_local_pipe_path(r"\\192.168.1.5\pipe\karta-core-default").is_err());
        assert!(validate_local_pipe_path(r"\\server\pipe\karta-core-default").is_err());
        assert!(validate_local_pipe_path(r"\\.\pipe\..\evil").is_err());
        assert!(validate_local_pipe_path(r"\\.\pipe\sub\karta").is_err());
        assert!(validate_local_pipe_path("").is_err());

        let ok = validate_local_pipe_path(DEFAULT_CORE_PIPE_NAME).expect("valid local pipe");
        assert_eq!(ok, DEFAULT_CORE_PIPE_NAME);
    }

    #[test]
    fn validates_stop_event_namespace() {
        assert!(validate_stop_event_name(DEFAULT_STOP_EVENT_NAME).is_ok());
        assert!(validate_stop_event_name(r"Local\karta-stop-test_123").is_ok());
        assert!(validate_stop_event_name(r"Global\karta-stop-default").is_err());
        assert!(validate_stop_event_name(r"Local\other-event").is_err());
        assert!(validate_stop_event_name(r"Local\karta-stop-").is_err());
    }
}
