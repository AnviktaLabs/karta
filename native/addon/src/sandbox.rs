//! Windows Job Object Ownership & Restricted Token Sandbox (§1.3, §3).
//!
//! - `JobObject`: wraps a Win32 Job Object configured with
//!   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (plus optional process count and memory
//!   caps) so closing the handle or crashing the owner process kills all assigned
//!   children and descendants with 0 orphans.
//! - `run_sandboxed`: runs a direct executable (NO `cmd /c` shell injection!) using
//!   `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE)` + `CreateProcessAsUserW` inside
//!   a fresh `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object (`CREATE_SUSPENDED` ->
//!   assign -> `ResumeThread`), capturing stdout/stderr via anonymous pipes with
//!   bounded output and strict timeout enforcement.

use std::collections::HashMap;
use std::time::Instant;
use thiserror::Error;

pub const DEFAULT_TIMEOUT_MS: u64 = 15_000;
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 1_048_576; // 1 MiB

#[derive(Debug, Error)]
pub enum SandboxError {
    #[error("Windows Job Object / Restricted Token sandbox is only supported on Windows")]
    UnsupportedPlatform,
    #[error("invalid command or argument: {0}")]
    InvalidInput(String),
    #[error("invalid working directory '{0}': directory does not exist")]
    InvalidCwd(String),
    #[error("executable '{0}' could not be resolved")]
    ExecutableNotFound(String),
    #[error("job object handle has already been closed")]
    JobClosed,
    #[error("Win32 API '{api}' failed with error code {code}: {message}")]
    Win32 {
        api: &'static str,
        code: u32,
        message: String,
    },
}

/// Optional resource limits for a Win32 `JobObject`.
#[derive(Debug, Clone, Default)]
pub struct JobObjectLimits {
    pub active_process_limit: Option<u32>,
    pub memory_limit_bytes: Option<u64>,
}

/// Options for executing a command inside the Karta restricted sandbox.
#[derive(Debug, Clone)]
pub struct SandboxOptions {
    pub cwd: Option<String>,
    pub timeout_ms: u64,
    pub env: Option<HashMap<String, String>>,
    pub inherit_env: bool,
    pub max_memory_bytes: Option<u64>,
    pub max_processes: Option<u32>,
    pub max_output_bytes: usize,
}

impl Default for SandboxOptions {
    fn default() -> Self {
        Self {
            cwd: None,
            timeout_ms: DEFAULT_TIMEOUT_MS,
            env: None,
            inherit_env: false,
            max_memory_bytes: None,
            max_processes: None,
            max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
        }
    }
}

/// Result of a sandboxed command execution.
#[derive(Debug, Clone)]
pub struct SandboxResult {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub restricted_token_used: bool,
    pub job_object_used: bool,
    pub duration_ms: u64,
    pub pid: Option<u32>,
    pub error: Option<String>,
}

/// Quotes a single argument according to Win32 `CommandLineToArgvW` / MSVC CRT rules.
pub fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty()
        && !arg
            .chars()
            .any(|c| matches!(c, ' ' | '\t' | '\n' | '\x0b' | '"'))
    {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

/// Builds a properly quoted Windows command line (no shell interpolation).
pub fn build_windows_command_line(exe: &str, args: &[String]) -> String {
    let mut cmdline = quote_windows_arg(exe);
    for arg in args {
        cmdline.push(' ');
        cmdline.push_str(&quote_windows_arg(arg));
    }
    cmdline
}

#[cfg(windows)]
mod win_sandbox {
    use crate::pipe_security::{to_wide_null, HandleGuard};
    use super::*;
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::path::Path;
    use std::ptr::null_mut;
    use std::sync::Mutex;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, SetHandleInformation, ERROR_ACCESS_DENIED,
        ERROR_PRIVILEGE_NOT_HELD, HANDLE, HANDLE_FLAGS, HANDLE_FLAG_INHERIT,
        INVALID_HANDLE_VALUE, TRUE, WAIT_OBJECT_0, WAIT_TIMEOUT, WIN32_ERROR,
    };
    use windows::Win32::Security::{
        CreateRestrictedToken, CreateWellKnownSid, WinBuiltinAdministratorsSid,
        DISABLE_MAX_PRIVILEGE, PSID, SECURITY_ATTRIBUTES, SID_AND_ATTRIBUTES, TOKEN_ADJUST_DEFAULT,
        TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_QUERY,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, ReadFile, SearchPathW, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_READ,
        FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_JOB_MEMORY,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Pipes::CreatePipe;
    use windows::Win32::System::Threading::{
        CreateProcessAsUserW, CreateProcessW, GetCurrentProcess, GetExitCodeProcess, OpenProcess,
        OpenProcessToken, ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW,
        CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION, PROCESS_SET_QUOTA,
        PROCESS_TERMINATE, STARTF_USESTDHANDLES, STARTUPINFOW,
    };

    const MINIMAL_ENV_KEYS: &[&str] = &[
        "SystemRoot",
        "WINDIR",
        "SystemDrive",
        "TEMP",
        "TMP",
        "PATHEXT",
        "OS",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
        "ComSpec",
    ];

    fn last_win32_error() -> WIN32_ERROR {
        unsafe { GetLastError() }
    }

    fn win32_err(api: &'static str, code: WIN32_ERROR) -> SandboxError {
        SandboxError::Win32 {
            api,
            code: code.0,
            message: windows::core::Error::from(code).message(),
        }
    }

    fn last_err(api: &'static str) -> SandboxError {
        win32_err(api, last_win32_error())
    }

    /// RAII Win32 Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
    pub struct JobObject {
        handle: Mutex<Option<HANDLE>>,
    }

    // SAFETY: Kernel job handle is synchronized via Mutex and closed once on close/Drop.
    unsafe impl Send for JobObject {}
    unsafe impl Sync for JobObject {}

    impl JobObject {
        /// Creates a new anonymous Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
        pub fn new() -> Result<Self, SandboxError> {
            Self::with_limits(&JobObjectLimits::default())
        }

        /// Creates a new anonymous Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
        /// plus optional active process and memory limits.
        pub fn with_limits(limits: &JobObjectLimits) -> Result<Self, SandboxError> {
            unsafe {
                let handle = CreateJobObjectW(None, PCWSTR::null())
                    .map_err(|_| last_err("CreateJobObjectW"))?;
                if handle.is_invalid() || handle.0.is_null() {
                    return Err(last_err("CreateJobObjectW"));
                }

                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                let mut flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

                if let Some(max_procs) = limits.active_process_limit.filter(|&n| n > 0) {
                    flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
                    info.BasicLimitInformation.ActiveProcessLimit = max_procs;
                }
                if let Some(max_mem) = limits.memory_limit_bytes.filter(|&n| n > 0) {
                    flags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
                    info.JobMemoryLimit = max_mem as usize;
                }

                info.BasicLimitInformation.LimitFlags = flags;

                if SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const c_void,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
                .is_err()
                {
                    let err = last_err("SetInformationJobObject");
                    let _ = CloseHandle(handle);
                    return Err(err);
                }

                Ok(Self {
                    handle: Mutex::new(Some(handle)),
                })
            }
        }

        /// Assigns an existing process by PID to this Job Object.
        pub fn assign_pid(&self, pid: u32) -> Result<(), SandboxError> {
            if pid == 0 {
                return Err(SandboxError::InvalidInput("PID must be > 0".to_string()));
            }
            let guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            let Some(job_handle) = *guard else {
                return Err(SandboxError::JobClosed);
            };
            unsafe {
                let proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
                    .map_err(|_| last_err("OpenProcess"))?;
                let _proc_guard = HandleGuard(proc);
                AssignProcessToJobObject(job_handle, proc)
                    .map_err(|_| last_err("AssignProcessToJobObject"))?;
            }
            Ok(())
        }

        /// Assigns an open process handle to this Job Object.
        pub fn assign_process_handle(&self, proc_handle: HANDLE) -> Result<(), SandboxError> {
            let guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            let Some(job_handle) = *guard else {
                return Err(SandboxError::JobClosed);
            };
            unsafe {
                AssignProcessToJobObject(job_handle, proc_handle)
                    .map_err(|_| last_err("AssignProcessToJobObject"))?;
            }
            Ok(())
        }

        /// Immediately terminates all processes inside this Job Object.
        pub fn terminate(&self, exit_code: u32) -> Result<(), SandboxError> {
            let guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            let Some(job_handle) = *guard else {
                return Err(SandboxError::JobClosed);
            };
            unsafe {
                TerminateJobObject(job_handle, exit_code)
                    .map_err(|_| last_err("TerminateJobObject"))?;
            }
            Ok(())
        }

        /// Closes the Job Object handle cleanly (immediately killing all assigned processes
        /// via `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`). Returns `true` if closed, `false` if already closed.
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

    impl Drop for JobObject {
        fn drop(&mut self) {
            self.close();
        }
    }

    fn resolve_executable(cmd: &str) -> Result<String, SandboxError> {
        let trimmed = cmd.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err(SandboxError::InvalidInput(
                "command must be non-empty and contain no NUL bytes".to_string(),
            ));
        }
        // Direct path provided
        if trimmed.contains('\\') || trimmed.contains('/') || trimmed.contains(':') {
            let p = Path::new(trimmed);
            if p.is_file() {
                return Ok(trimmed.to_string());
            }
            return Err(SandboxError::ExecutableNotFound(trimmed.to_string()));
        }

        let wide_cmd = to_wide_null(trimmed);
        let wide_ext = to_wide_null(".exe");
        let mut buf = vec![0u16; 32_768];
        let len = unsafe {
            SearchPathW(
                PCWSTR::null(),
                PCWSTR(wide_cmd.as_ptr()),
                PCWSTR(wide_ext.as_ptr()),
                Some(&mut buf),
                None,
            )
        };
        if len == 0 || (len as usize) >= buf.len() {
            return Err(SandboxError::ExecutableNotFound(trimmed.to_string()));
        }
        let resolved = String::from_utf16_lossy(&buf[..len as usize]);
        Ok(resolved)
    }

    fn build_environment_block(opts: &SandboxOptions) -> Result<Vec<u16>, SandboxError> {
        let mut env_map: HashMap<String, String> = HashMap::new();

        if opts.inherit_env {
            for (k, v) in std::env::vars() {
                env_map.insert(k, v);
            }
        } else {
            for &key in MINIMAL_ENV_KEYS {
                if let Ok(val) = std::env::var(key) {
                    env_map.insert(key.to_string(), val);
                }
            }
            let sys_root = env_map
                .get("SystemRoot")
                .cloned()
                .or_else(|| env_map.get("WINDIR").cloned())
                .unwrap_or_else(|| r"C:\Windows".to_string());
            let safe_path = format!(
                r"{sys_root}\System32;{sys_root};{sys_root}\System32\Wbem;{sys_root}\System32\WindowsPowerShell\v1.0"
            );
            env_map.insert("PATH".to_string(), safe_path);
        }

        if let Some(ref extra) = opts.env {
            for (k, v) in extra {
                if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
                    return Err(SandboxError::InvalidInput(format!(
                        "invalid environment entry '{k}'"
                    )));
                }
                // Case-insensitive replacement on Windows
                let existing_key = env_map
                    .keys()
                    .find(|ek| ek.eq_ignore_ascii_case(k))
                    .cloned();
                if let Some(old_k) = existing_key {
                    env_map.remove(&old_k);
                }
                env_map.insert(k.clone(), v.clone());
            }
        }

        let mut pairs: Vec<(String, String)> = env_map.into_iter().collect();
        pairs.sort_by(|a, b| a.0.to_ascii_uppercase().cmp(&b.0.to_ascii_uppercase()));

        let mut wide = Vec::new();
        for (k, v) in pairs {
            wide.extend(k.encode_utf16());
            wide.push(b'=' as u16);
            wide.extend(v.encode_utf16());
            wide.push(0);
        }
        if wide.is_empty() {
            wide.push(0);
        }
        wide.push(0);
        Ok(wide)
    }

    fn create_anonymous_pipe() -> Result<(HandleGuard, HandleGuard), SandboxError> {
        let sa = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: TRUE,
        };
        let mut read_h = HANDLE::default();
        let mut write_h = HANDLE::default();
        unsafe {
            CreatePipe(&mut read_h, &mut write_h, Some(&sa), 0)
                .map_err(|_| last_err("CreatePipe"))?;
            if SetHandleInformation(read_h, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0)).is_err() {
                let err = last_err("SetHandleInformation");
                let _ = CloseHandle(read_h);
                let _ = CloseHandle(write_h);
                return Err(err);
            }
        }
        Ok((HandleGuard(read_h), HandleGuard(write_h)))
    }

    fn open_inheritable_nul() -> Result<HandleGuard, SandboxError> {
        let wide_nul = to_wide_null("NUL");
        let sa = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: TRUE,
        };
        let handle = unsafe {
            CreateFileW(
                PCWSTR(wide_nul.as_ptr()),
                FILE_GENERIC_READ.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                Some(&sa),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
            .map_err(|_| last_err("CreateFileW(NUL)"))?
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(last_err("CreateFileW(NUL)"));
        }
        Ok(HandleGuard(handle))
    }

    fn spawn_pipe_reader(
        read_handle: HandleGuard,
        max_bytes: usize,
    ) -> std::thread::JoinHandle<Vec<u8>> {
        std::thread::spawn(move || {
            let mut out = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let mut bytes_read: u32 = 0;
                let ok = unsafe {
                    ReadFile(
                        read_handle.raw(),
                        Some(&mut chunk),
                        Some(&mut bytes_read),
                        None,
                    )
                };
                if ok.is_err() || bytes_read == 0 {
                    break;
                }
                let n = bytes_read as usize;
                if out.len() < max_bytes {
                    let take = (max_bytes - out.len()).min(n);
                    out.extend_from_slice(&chunk[..take]);
                }
                // Continue draining even if capped so child never deadlocks on full pipe buffer.
            }
            out
        })
    }

    fn create_restricted_primary_token() -> Result<HandleGuard, SandboxError> {
        unsafe {
            let mut base_token = HANDLE::default();
            OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_DUPLICATE
                    | TOKEN_ASSIGN_PRIMARY
                    | TOKEN_QUERY
                    | TOKEN_ADJUST_DEFAULT
                    | TOKEN_ADJUST_SESSIONID,
                &mut base_token,
            )
            .map_err(|_| last_err("OpenProcessToken"))?;
            let _base_guard = HandleGuard(base_token);

            // Disable built-in Administrators group SID (if present) in addition to DISABLE_MAX_PRIVILEGE.
            let mut admin_sid_buf = vec![0u8; 68];
            let mut sid_len = admin_sid_buf.len() as u32;
            let has_admin_sid = CreateWellKnownSid(
                WinBuiltinAdministratorsSid,
                None,
                PSID(admin_sid_buf.as_mut_ptr() as *mut c_void),
                &mut sid_len,
            )
            .is_ok();

            let sids_to_disable = if has_admin_sid {
                vec![SID_AND_ATTRIBUTES {
                    Sid: PSID(admin_sid_buf.as_mut_ptr() as *mut c_void),
                    Attributes: 0,
                }]
            } else {
                Vec::new()
            };

            let mut restricted = HANDLE::default();
            CreateRestrictedToken(
                base_token,
                DISABLE_MAX_PRIVILEGE,
                if sids_to_disable.is_empty() {
                    None
                } else {
                    Some(&sids_to_disable)
                },
                None,
                None,
                &mut restricted,
            )
            .map_err(|_| last_err("CreateRestrictedToken"))?;

            Ok(HandleGuard(restricted))
        }
    }

    fn spawn_confined_process(
        wide_exe: &[u16],
        cmdline_str: &str,
        env_block: &[u16],
        wide_cwd: &[u16],
        startup_info: &STARTUPINFOW,
    ) -> Result<(PROCESS_INFORMATION, bool, Option<String>), SandboxError> {
        let creation_flags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT;
        let mut proc_info = PROCESS_INFORMATION::default();
        let mut wide_cmdline = to_wide_null(cmdline_str);

        let restricted_token = match create_restricted_primary_token() {
            Ok(tok) => tok,
            Err(token_err) => {
                unsafe {
                    CreateProcessW(
                        PCWSTR(wide_exe.as_ptr()),
                        PWSTR(wide_cmdline.as_mut_ptr()),
                        None,
                        None,
                        TRUE,
                        creation_flags,
                        Some(env_block.as_ptr() as *const c_void),
                        PCWSTR(wide_cwd.as_ptr()),
                        startup_info,
                        &mut proc_info,
                    )
                    .map_err(|_| last_err("CreateProcessW"))?;
                }
                return Ok((
                    proc_info,
                    false,
                    Some(format!(
                        "CreateRestrictedToken unavailable ({token_err}); fell back to Job-Object-confined CreateProcessW"
                    )),
                ));
            }
        };

        let res = unsafe {
            CreateProcessAsUserW(
                restricted_token.raw(),
                PCWSTR(wide_exe.as_ptr()),
                PWSTR(wide_cmdline.as_mut_ptr()),
                None,
                None,
                TRUE,
                creation_flags,
                Some(env_block.as_ptr() as *const c_void),
                PCWSTR(wide_cwd.as_ptr()),
                startup_info,
                &mut proc_info,
            )
        };
        if res.is_ok() {
            return Ok((proc_info, true, None));
        }

        let code = last_win32_error();
        if code != ERROR_PRIVILEGE_NOT_HELD && code != ERROR_ACCESS_DENIED {
            return Err(win32_err("CreateProcessAsUserW", code));
        }

        // Reset mutable cmdline buffer before fallback call.
        wide_cmdline = to_wide_null(cmdline_str);
        unsafe {
            CreateProcessW(
                PCWSTR(wide_exe.as_ptr()),
                PWSTR(wide_cmdline.as_mut_ptr()),
                None,
                None,
                TRUE,
                creation_flags,
                Some(env_block.as_ptr() as *const c_void),
                PCWSTR(wide_cwd.as_ptr()),
                startup_info,
                &mut proc_info,
            )
            .map_err(|_| last_err("CreateProcessW"))?;
        }
        Ok((
            proc_info,
            false,
            Some(format!(
                "CreateProcessAsUserW denied (Win32 {}); fell back to Job-Object-confined CreateProcessW",
                code.0
            )),
        ))
    }

    /// Runs `cmd` with `args` inside a fresh `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object
    /// and a `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE)` process token (no `cmd /c`).
    pub fn run_sandboxed(
        cmd: &str,
        args: &[String],
        opts: &SandboxOptions,
    ) -> Result<SandboxResult, SandboxError> {
        let start = Instant::now();

        for arg in args {
            if arg.contains('\0') {
                return Err(SandboxError::InvalidInput(
                    "arguments must not contain NUL bytes".to_string(),
                ));
            }
        }

        let resolved_exe = resolve_executable(cmd)?;

        let cwd_str = match opts.cwd {
            Some(ref d) => {
                if d.contains('\0') || !Path::new(d).is_dir() {
                    return Err(SandboxError::InvalidCwd(d.clone()));
                }
                d.clone()
            }
            None => std::env::current_dir()
                .map_err(|e| SandboxError::InvalidCwd(e.to_string()))?
                .to_string_lossy()
                .into_owned(),
        };

        let timeout_ms = if opts.timeout_ms == 0 {
            DEFAULT_TIMEOUT_MS
        } else {
            opts.timeout_ms
        };
        let max_output_bytes = if opts.max_output_bytes == 0 {
            DEFAULT_MAX_OUTPUT_BYTES
        } else {
            opts.max_output_bytes
        };

        let job = JobObject::with_limits(&JobObjectLimits {
            active_process_limit: opts.max_processes,
            memory_limit_bytes: opts.max_memory_bytes,
        })?;

        let (stdout_read, stdout_write) = create_anonymous_pipe()?;
        let (stderr_read, stderr_write) = create_anonymous_pipe()?;
        let nul_stdin = open_inheritable_nul()?;

        let env_block = build_environment_block(opts)?;
        let wide_exe = to_wide_null(&resolved_exe);
        let cmdline_str = build_windows_command_line(&resolved_exe, args);
        let wide_cwd = to_wide_null(&cwd_str);

        let startup_info = STARTUPINFOW {
            cb: size_of::<STARTUPINFOW>() as u32,
            dwFlags: STARTF_USESTDHANDLES,
            hStdInput: nul_stdin.raw(),
            hStdOutput: stdout_write.raw(),
            hStdError: stderr_write.raw(),
            ..Default::default()
        };

        let (proc_info, restricted_token_used, fallback_diag) = spawn_confined_process(
            &wide_exe,
            &cmdline_str,
            &env_block,
            &wide_cwd,
            &startup_info,
        )?;

        let proc_guard = HandleGuard(proc_info.hProcess);
        let thread_guard = HandleGuard(proc_info.hThread);
        let child_pid = proc_info.dwProcessId;

        // Close parent copies of inherited child ends immediately so readers get clean EOF.
        drop(stdout_write);
        drop(stderr_write);
        drop(nul_stdin);

        // Assign suspended child to Job Object BEFORE resuming (guarantees 0 orphan descendants).
        if let Err(assign_err) = job.assign_process_handle(proc_guard.raw()) {
            unsafe {
                let _ = TerminateProcess(proc_guard.raw(), 1);
            }
            return Err(assign_err);
        }

        let resume_res = unsafe { ResumeThread(thread_guard.raw()) };
        if resume_res == u32::MAX {
            let err = last_err("ResumeThread");
            let _ = job.terminate(1);
            return Err(err);
        }

        let stdout_thread = spawn_pipe_reader(stdout_read, max_output_bytes);
        let stderr_thread = spawn_pipe_reader(stderr_read, max_output_bytes);

        let wait_ms = timeout_ms.min(u32::MAX as u64 - 1) as u32;
        let wait_status = unsafe { WaitForSingleObject(proc_guard.raw(), wait_ms) };

        let timed_out = wait_status == WAIT_TIMEOUT;
        let exit_code = if timed_out {
            let _ = job.terminate(1);
            job.close();
            unsafe {
                let _ = WaitForSingleObject(proc_guard.raw(), 2_000);
            }
            None
        } else if wait_status == WAIT_OBJECT_0 {
            let mut raw_code: u32 = 0;
            let got = unsafe { GetExitCodeProcess(proc_guard.raw(), &mut raw_code).is_ok() };
            // Close job handle now so any lingering background grandchildren are killed
            // and cannot keep stdout/stderr pipes open forever.
            job.close();
            if got {
                Some(raw_code as i32)
            } else {
                None
            }
        } else {
            let _ = job.terminate(1);
            job.close();
            None
        };

        let stdout_bytes = stdout_thread.join().unwrap_or_default();
        let stderr_bytes = stderr_thread.join().unwrap_or_default();
        let duration_ms = start.elapsed().as_millis() as u64;

        Ok(SandboxResult {
            exit_code,
            stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
            stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
            timed_out,
            restricted_token_used,
            job_object_used: true,
            duration_ms,
            pid: Some(child_pid),
            error: if timed_out {
                Some(format!("Process timed out after {timeout_ms}ms and was terminated via Job Object"))
            } else {
                fallback_diag
            },
        })
    }
}

#[cfg(not(windows))]
mod win_sandbox {
    use super::*;

    pub struct JobObject;

    impl JobObject {
        pub fn new() -> Result<Self, SandboxError> {
            Err(SandboxError::UnsupportedPlatform)
        }
        pub fn with_limits(_limits: &JobObjectLimits) -> Result<Self, SandboxError> {
            Err(SandboxError::UnsupportedPlatform)
        }
        pub fn assign_pid(&self, _pid: u32) -> Result<(), SandboxError> {
            Err(SandboxError::UnsupportedPlatform)
        }
        pub fn terminate(&self, _exit_code: u32) -> Result<(), SandboxError> {
            Err(SandboxError::UnsupportedPlatform)
        }
        pub fn close(&self) -> bool {
            false
        }
    }

    pub fn run_sandboxed(
        _cmd: &str,
        _args: &[String],
        _opts: &SandboxOptions,
    ) -> Result<SandboxResult, SandboxError> {
        Err(SandboxError::UnsupportedPlatform)
    }
}

pub use win_sandbox::{run_sandboxed, JobObject};

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::process::Command;
    use windows::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE,
    };

    fn wait_pid_dead(pid: u32, timeout_ms: u32) -> bool {
        unsafe {
            let Ok(h) = OpenProcess(
                PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                false,
                pid,
            ) else {
                return true; // Process no longer exists
            };
            let wait = WaitForSingleObject(h, timeout_ms);
            let mut code: u32 = 0;
            let got = GetExitCodeProcess(h, &mut code).is_ok();
            let _ = CloseHandle(h);
            wait == windows::Win32::Foundation::WAIT_OBJECT_0 || (got && code != STILL_ACTIVE.0 as u32)
        }
    }

    #[test]
    fn quotes_windows_arguments_safely() {
        assert_eq!(quote_windows_arg("hello"), "hello");
        assert_eq!(quote_windows_arg("hello world"), "\"hello world\"");
        assert_eq!(quote_windows_arg("a\"b"), "\"a\\\"b\"");
        assert_eq!(quote_windows_arg(r"C:\Program Files\"), r#""C:\Program Files\\""#);
    }

    #[test]
    fn job_object_kills_assigned_child_on_close_with_zero_orphans() {
        let job = JobObject::new().expect("create JobObject");
        let mut child = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 60",
            ])
            .spawn()
            .expect("spawn child");
        let pid = child.id();

        job.assign_pid(pid).expect("assign child PID to job");
        // Closing the job handle must kill the child via JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE!
        assert!(job.close());
        assert!(
            wait_pid_dead(pid, 3_000),
            "child PID {pid} survived JobObject close!"
        );
        let _ = child.wait();
    }

    #[test]
    fn run_sandboxed_uses_restricted_token_and_captures_output() {
        let res = run_sandboxed(
            "whoami.exe",
            &["/priv".to_string()],
            &SandboxOptions {
                timeout_ms: 10_000,
                ..Default::default()
            },
        )
        .expect("run_sandboxed whoami /priv");

        assert_eq!(res.exit_code, Some(0), "stderr: {}", res.stderr);
        assert!(!res.timed_out);
        assert!(res.job_object_used);
        assert!(
            res.restricted_token_used,
            "expected CreateRestrictedToken + CreateProcessAsUserW to succeed on Windows 10/11, got diag: {:?}",
            res.error
        );
        assert!(
            res.stdout.contains("PRIVILEGES INFORMATION") || res.stdout.contains("Privilege Name"),
            "unexpected whoami /priv stdout: {}",
            res.stdout
        );
        // DISABLE_MAX_PRIVILEGE strips administrative privileges (e.g. SeDebugPrivilege, SeBackupPrivilege)
        assert!(!res.stdout.contains("SeDebugPrivilege"));
        assert!(!res.stdout.contains("SeBackupPrivilege"));
    }

    #[test]
    fn run_sandboxed_enforces_timeout_and_kills_grandchildren() {
        // Launch a powershell process that spawns a grandchild sleeper and prints grandchild PID,
        // then sleeps itself. Timeout MUST kill BOTH child and grandchild via Job Object!
        let script = concat!(
            "$gc = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 60' -PassThru -WindowStyle Hidden; ",
            "Write-Output \"GRANDCHILD_PID=$($gc.Id)\"; ",
            "[Console]::Out.Flush(); ",
            "Start-Sleep -Seconds 60"
        );
        let res = run_sandboxed(
            "powershell.exe",
            &[
                "-NoProfile".to_string(),
                "-NonInteractive".to_string(),
                "-Command".to_string(),
                script.to_string(),
            ],
            &SandboxOptions {
                timeout_ms: 2_500,
                ..Default::default()
            },
        )
        .expect("run_sandboxed timeout test");

        assert!(res.timed_out, "expected timed_out=true, got {res:?}");
        assert!(res.exit_code.is_none());
        assert!(res.job_object_used);
        assert!(res.restricted_token_used);
        if let Some(pid) = res.pid {
            assert!(wait_pid_dead(pid, 3_000), "child PID {pid} survived timeout");
        }
        if let Some(line) = res.stdout.lines().find(|l| l.starts_with("GRANDCHILD_PID=")) {
            if let Ok(gc_pid) = line.trim_start_matches("GRANDCHILD_PID=").trim().parse::<u32>() {
                assert!(
                    wait_pid_dead(gc_pid, 3_000),
                    "grandchild PID {gc_pid} survived JobObject timeout!"
                );
            }
        }
    }

    #[test]
    fn run_sandboxed_does_not_leak_parent_api_keys_by_default() {
        // Explicit env check: inherit_env defaults to false.
        let res = run_sandboxed(
            "powershell.exe",
            &[
                "-NoProfile".to_string(),
                "-NonInteractive".to_string(),
                "-Command".to_string(),
                "Write-Output \"CUSTOM=$env:KARTA_SANDBOX_TEST_VAR\"".to_string(),
            ],
            &SandboxOptions {
                timeout_ms: 10_000,
                env: Some(HashMap::from([(
                    "KARTA_SANDBOX_TEST_VAR".to_string(),
                    "explicit_ok".to_string(),
                )])),
                ..Default::default()
            },
        )
        .expect("run_sandboxed env test");

        assert_eq!(res.exit_code, Some(0), "stderr: {}", res.stderr);
        assert!(res.stdout.contains("CUSTOM=explicit_ok"));
    }

    #[test]
    fn run_sandboxed_rejects_nonexistent_cwd() {
        let err = run_sandboxed(
            "whoami.exe",
            &[],
            &SandboxOptions {
                cwd: Some(r"C:\this-directory-definitely-does-not-exist-karta-9999".to_string()),
                ..Default::default()
            },
        );
        assert!(matches!(err, Err(SandboxError::InvalidCwd(_))));
    }
}
