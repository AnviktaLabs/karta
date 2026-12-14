//! Named-pipe JSON-RPC 2.0 client connecting Tauri shell to `karta-core` (§1.3).
//!
//! Enforces local-only pipe paths (`\\.\pipe\karta-core-...`) and verifies live
//! current-user-SID protected DACL ownership BEFORE transmitting any RPC bytes.

use crate::pipe_security::{
    validate_local_pipe_path, verify_pipe_handle_current_user_only, PipeSecurityError,
    DEFAULT_CORE_PIPE_NAME, DEFAULT_STOP_EVENT_NAME,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use thiserror::Error;

pub const DEFAULT_RPC_TIMEOUT_MS: u32 = 5_000;
const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024; // 4 MiB ceiling per JSON-RPC frame

#[derive(Debug, Error)]
pub enum CoreClientError {
    #[error("invalid pipe configuration: {0}")]
    InvalidPipe(#[from] PipeSecurityError),
    #[error("refused to talk to pipe '{pipe}': {reason}")]
    UntrustedPipeDacl { pipe: String, reason: String },
    #[error("core pipe '{pipe}' unavailable: {message}")]
    ConnectionFailed { pipe: String, message: String },
    #[error("I/O error on pipe '{pipe}': {message}")]
    Io { pipe: String, message: String },
    #[error("JSON-RPC framing error: {0}")]
    Framing(String),
    #[error("JSON-RPC error {code}: {message}")]
    RpcError {
        code: i64,
        message: String,
        data: Option<Value>,
    },
    #[error("named pipe RPC is only supported on Windows")]
    UnsupportedPlatform,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    pub id: Value,
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CoreEventNotification {
    pub jsonrpc: String,
    pub method: String,
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub enum InboundRpcFrame {
    Response(JsonRpcResponse),
    Notification(CoreEventNotification),
}

/// Encodes a JSON-RPC 2.0 request as a single newline-delimited UTF-8 frame.
pub fn encode_rpc_request(
    id: u64,
    method: &str,
    params: Option<Value>,
) -> Result<String, CoreClientError> {
    let trimmed = method.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err(CoreClientError::Framing(
            "RPC method name must be non-empty single-line string".to_string(),
        ));
    }
    let req = JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: Value::from(id),
        method: trimmed.to_string(),
        params,
    };
    let mut line =
        serde_json::to_string(&req).map_err(|e| CoreClientError::Framing(e.to_string()))?;
    line.push('\n');
    Ok(line)
}

/// Decodes a single newline-delimited JSON-RPC 2.0 response or `core.event` notification.
pub fn decode_rpc_line(line: &str) -> Result<InboundRpcFrame, CoreClientError> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err(CoreClientError::Framing(
            "Empty JSON-RPC line received".to_string(),
        ));
    }
    let raw: Value = serde_json::from_str(trimmed)
        .map_err(|e| CoreClientError::Framing(format!("Invalid JSON frame: {e}")))?;

    let version = raw.get("jsonrpc").and_then(Value::as_str);
    if version != Some("2.0") {
        return Err(CoreClientError::Framing(
            "Frame missing jsonrpc=\"2.0\"".to_string(),
        ));
    }

    if raw.get("id").is_some() {
        let resp: JsonRpcResponse = serde_json::from_value(raw)
            .map_err(|e| CoreClientError::Framing(format!("Invalid JSON-RPC response: {e}")))?;
        return Ok(InboundRpcFrame::Response(resp));
    }
    if raw.get("method").and_then(Value::as_str).is_some() {
        let notif: CoreEventNotification = serde_json::from_value(raw)
            .map_err(|e| CoreClientError::Framing(format!("Invalid JSON-RPC notification: {e}")))?;
        return Ok(InboundRpcFrame::Notification(notif));
    }
    Err(CoreClientError::Framing(
        "JSON-RPC frame has neither 'id' nor 'method'".to_string(),
    ))
}

/// Stateful client configuration for communicating with `karta-core` over a local named pipe.
pub struct CoreClient {
    pipe_name: String,
    stop_event_name: String,
    next_id: AtomicU64,
    last_known_core_pid: AtomicU32,
    timeout_ms: u32,
}

impl CoreClient {
    pub fn from_env() -> Self {
        let pipe_name = std::env::var("KARTA_CORE_PIPE")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_CORE_PIPE_NAME.to_string());
        let stop_event_name = std::env::var("KARTA_STOP_EVENT")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_STOP_EVENT_NAME.to_string());
        Self::new(pipe_name, stop_event_name)
    }

    pub fn new(pipe_name: String, stop_event_name: String) -> Self {
        Self {
            pipe_name,
            stop_event_name,
            next_id: AtomicU64::new(1),
            last_known_core_pid: AtomicU32::new(0),
            timeout_ms: DEFAULT_RPC_TIMEOUT_MS,
        }
    }

    pub fn pipe_name(&self) -> &str {
        &self.pipe_name
    }

    pub fn stop_event_name(&self) -> &str {
        &self.stop_event_name
    }

    pub fn last_known_core_pid(&self) -> Option<u32> {
        let pid = self.last_known_core_pid.load(Ordering::Acquire);
        if pid == 0 {
            None
        } else {
            Some(pid)
        }
    }

    pub fn set_last_known_core_pid(&self, pid: Option<u32>) {
        self.last_known_core_pid
            .store(pid.unwrap_or(0), Ordering::Release);
    }

    pub fn call(&self, method: &str, params: Option<Value>) -> Result<Value, CoreClientError> {
        let validated_pipe = validate_local_pipe_path(&self.pipe_name)?;
        let req_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = encode_rpc_request(req_id, method, params)?;
        let resp = send_pipe_request(&validated_pipe, req_id, payload.as_bytes(), self.timeout_ms)?;

        if let Some(err) = resp.error {
            return Err(CoreClientError::RpcError {
                code: err.code,
                message: err.message,
                data: err.data,
            });
        }

        let result = resp.result.unwrap_or(Value::Null);
        if method == "core.status" || method == "core.ping" {
            if let Some(pid) = result
                .get("pid")
                .and_then(Value::as_u64)
                .filter(|&p| p > 0 && p <= u32::MAX as u64)
            {
                self.last_known_core_pid
                    .store(pid as u32, Ordering::Release);
            }
        }

        Ok(result)
    }
}

#[cfg(windows)]
mod win_pipe {
    use super::*;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_PIPE_BUSY, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, ReadFile, WriteFile, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_READ,
        FILE_GENERIC_WRITE, OPEN_EXISTING, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
    };
    use windows::Win32::System::Pipes::WaitNamedPipeW;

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

    fn open_pipe_with_retry(pipe_name: &str, timeout_ms: u32) -> Result<HandleGuard, CoreClientError> {
        let wide: Vec<u16> = pipe_name.encode_utf16().chain(std::iter::once(0)).collect();
        let flags = FILE_ATTRIBUTE_NORMAL | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION;

        for attempt in 1..=5 {
            let open_res = unsafe {
                CreateFileW(
                    PCWSTR(wide.as_ptr()),
                    (FILE_GENERIC_READ | FILE_GENERIC_WRITE).0,
                    Default::default(),
                    None,
                    OPEN_EXISTING,
                    flags,
                    None,
                )
            };
            match open_res {
                Ok(h) if h != INVALID_HANDLE_VALUE => return Ok(HandleGuard(h)),
                Ok(_) => {
                    return Err(CoreClientError::ConnectionFailed {
                        pipe: pipe_name.to_string(),
                        message: "CreateFileW returned INVALID_HANDLE_VALUE".to_string(),
                    });
                }
                Err(_) if unsafe { GetLastError() } == ERROR_PIPE_BUSY && attempt < 5 => {
                    let _ = unsafe { WaitNamedPipeW(PCWSTR(wide.as_ptr()), timeout_ms) };
                }
                Err(err) => {
                    return Err(CoreClientError::ConnectionFailed {
                        pipe: pipe_name.to_string(),
                        message: err.message(),
                    });
                }
            }
        }

        unreachable!("pipe open loop always returns by attempt 5")
    }

    fn write_all_pipe(
        handle: HANDLE,
        pipe_name: &str,
        payload: &[u8],
    ) -> Result<(), CoreClientError> {
        let mut written_total = 0usize;
        while written_total < payload.len() {
            let mut written = 0u32;
            unsafe {
                WriteFile(
                    handle,
                    Some(&payload[written_total..]),
                    Some(&mut written),
                    None,
                )
            }
            .map_err(|e| CoreClientError::Io {
                pipe: pipe_name.to_string(),
                message: format!("WriteFile failed: {}", e.message()),
            })?;
            if written == 0 {
                return Err(CoreClientError::Io {
                    pipe: pipe_name.to_string(),
                    message: "WriteFile wrote 0 bytes".to_string(),
                });
            }
            written_total += written as usize;
        }
        Ok(())
    }

    fn take_matching_response(
        accum: &mut Vec<u8>,
        expected_val: &Value,
    ) -> Result<Option<JsonRpcResponse>, CoreClientError> {
        while let Some(pos) = accum.iter().position(|&b| b == b'\n') {
            let line_bytes: Vec<u8> = accum.drain(..=pos).collect();
            let line_str = String::from_utf8(line_bytes)
                .map_err(|e| CoreClientError::Framing(format!("Non-UTF-8 pipe frame: {e}")))?;
            if line_str.trim().is_empty() {
                continue;
            }
            match decode_rpc_line(&line_str)? {
                InboundRpcFrame::Response(resp)
                    if resp.id == *expected_val || resp.id.is_null() =>
                {
                    return Ok(Some(resp));
                }
                InboundRpcFrame::Response(_) | InboundRpcFrame::Notification(_) => continue,
            }
        }
        Ok(None)
    }

    pub fn send_pipe_request(
        pipe_name: &str,
        expected_id: u64,
        payload: &[u8],
        timeout_ms: u32,
    ) -> Result<JsonRpcResponse, CoreClientError> {
        let guard = open_pipe_with_retry(pipe_name, timeout_ms)?;

        // Security invariant (§1.3): verify current-user-SID protected DACL BEFORE sending any bytes.
        let dacl = verify_pipe_handle_current_user_only(guard.0 .0 as isize, pipe_name)?;
        if !dacl.current_user_only {
            return Err(CoreClientError::UntrustedPipeDacl {
                pipe: pipe_name.to_string(),
                reason: dacl
                    .error
                    .unwrap_or_else(|| "Named pipe DACL is not locked to current user SID".to_string()),
            });
        }

        write_all_pipe(guard.0, pipe_name, payload)?;

        let mut accum = Vec::<u8>::with_capacity(4096);
        let mut chunk = [0u8; 4096];
        let expected_val = Value::from(expected_id);

        loop {
            if let Some(resp) = take_matching_response(&mut accum, &expected_val)? {
                return Ok(resp);
            }
            if accum.len() >= MAX_FRAME_BYTES {
                return Err(CoreClientError::Framing(
                    "JSON-RPC response exceeded 4 MiB frame limit".to_string(),
                ));
            }

            let mut read_bytes = 0u32;
            let read_res =
                unsafe { ReadFile(guard.0, Some(&mut chunk), Some(&mut read_bytes), None) };
            if let Err(e) = read_res {
                return Err(CoreClientError::Io {
                    pipe: pipe_name.to_string(),
                    message: format!("ReadFile failed: {}", e.message()),
                });
            }
            if read_bytes == 0 {
                return Err(CoreClientError::Io {
                    pipe: pipe_name.to_string(),
                    message: "Core closed named pipe before sending RPC response".to_string(),
                });
            }
            accum.extend_from_slice(&chunk[..read_bytes as usize]);
        }
    }
}

#[cfg(windows)]
use win_pipe::send_pipe_request;

#[cfg(not(windows))]
fn send_pipe_request(
    _pipe_name: &str,
    _expected_id: u64,
    _payload: &[u8],
    _timeout_ms: u32,
) -> Result<JsonRpcResponse, CoreClientError> {
    Err(CoreClientError::UnsupportedPlatform)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn encodes_and_decodes_jsonrpc_frames() {
        let encoded = encode_rpc_request(42, "core.status", Some(json!({}))).expect("encode");
        assert!(encoded.ends_with('\n'));
        assert_eq!(encoded.matches('\n').count(), 1);
        let parsed: JsonRpcRequest = serde_json::from_str(encoded.trim()).expect("parse request");
        assert_eq!(parsed.jsonrpc, "2.0");
        assert_eq!(parsed.id, json!(42));
        assert_eq!(parsed.method, "core.status");

        let resp_line = r#"{"jsonrpc":"2.0","id":42,"result":{"pong":true,"pid":1234}}"#;
        match decode_rpc_line(resp_line).expect("decode response") {
            InboundRpcFrame::Response(r) => {
                assert_eq!(r.id, json!(42));
                assert_eq!(r.result.unwrap()["pid"], json!(1234));
            }
            other => panic!("expected response, got {other:?}"),
        }

        let notif_line = r#"{"jsonrpc":"2.0","method":"core.event","params":{"event":"task_step","timestamp":"2026-12-13T00:00:00Z","data":{}}}"#;
        match decode_rpc_line(notif_line).expect("decode notif") {
            InboundRpcFrame::Notification(n) => {
                assert_eq!(n.method, "core.event");
                assert_eq!(n.params["event"], json!("task_step"));
            }
            other => panic!("expected notification, got {other:?}"),
        }
    }

    #[test]
    fn rejects_invalid_frames_and_remote_pipe_calls() {
        assert!(encode_rpc_request(1, "", None).is_err());
        assert!(encode_rpc_request(1, "bad\nmethod", None).is_err());
        assert!(decode_rpc_line("").is_err());
        assert!(decode_rpc_line(r#"{"jsonrpc":"1.0","id":1}"#).is_err());

        let remote_client = CoreClient::new(
            r"\\10.0.0.5\pipe\karta-core-default".to_string(),
            DEFAULT_STOP_EVENT_NAME.to_string(),
        );
        let err = remote_client.call("core.ping", None).unwrap_err();
        assert!(matches!(err, CoreClientError::InvalidPipe(_)));
    }

    #[cfg(windows)]
    #[test]
    fn talks_to_sid_verified_pipe_and_refuses_everyone_pipe() {
        use crate::pipe_security::build_current_user_dacl_sd;
        use std::ffi::c_void;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL, INVALID_HANDLE_VALUE};
        use windows::Win32::Security::Authorization::{
            ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
        };
        use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
        use windows::Win32::Storage::FileSystem::{ReadFile, WriteFile, PIPE_ACCESS_DUPLEX};
        use windows::Win32::System::Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_TYPE_BYTE, PIPE_WAIT,
        };

        // 1. Valid current-user SID pipe round-trip (with interleaved notification before response).
        let pipe_name = format!(r"\\.\pipe\karta-core-test-{}", uuid::Uuid::new_v4());
        let wide: Vec<u16> = pipe_name.encode_utf16().chain(std::iter::once(0)).collect();
        let sd = build_current_user_dacl_sd().expect("build SD");
        let sa = sd.security_attributes();

        let server = unsafe {
            CreateNamedPipeW(
                PCWSTR(wide.as_ptr()),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                8192,
                8192,
                0,
                Some(&sa),
            )
        };
        assert_ne!(server, INVALID_HANDLE_VALUE);
        let srv_raw = server.0 as usize;

        let server_thread = std::thread::spawn(move || unsafe {
            let h = HANDLE(srv_raw as *mut c_void);
            let _ = ConnectNamedPipe(h, None);
            let mut buf = [0u8; 4096];
            let mut read = 0u32;
            let _ = ReadFile(h, Some(&mut buf), Some(&mut read), None);
            let req_str = String::from_utf8_lossy(&buf[..read as usize]);
            let req: JsonRpcRequest = serde_json::from_str(req_str.trim()).expect("server parse");
            let notif = "{\"jsonrpc\":\"2.0\",\"method\":\"core.event\",\"params\":{\"event\":\"task_step\",\"timestamp\":\"2026-12-13T00:00:00Z\",\"data\":{}}}\n";
            let resp = format!(
                "{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"pong\":true,\"pid\":43210,\"timestamp\":\"2026-12-13T00:00:00Z\"}}}}\n",
                req.id
            );
            let combined = format!("{notif}{resp}");
            let mut written = 0u32;
            let _ = WriteFile(h, Some(combined.as_bytes()), Some(&mut written), None);
            let _ = CloseHandle(h);
        });

        let client = CoreClient::new(pipe_name.clone(), DEFAULT_STOP_EVENT_NAME.to_string());
        let res = client.call("core.ping", Some(json!({}))).expect("ping ok");
        assert_eq!(res["pong"], json!(true));
        assert_eq!(client.last_known_core_pid(), Some(43210));
        server_thread.join().expect("server thread");

        // 2. Permissive Everyone DACL pipe MUST be rejected before sending any bytes!
        let bad_pipe = format!(r"\\.\pipe\karta-core-bad-{}", uuid::Uuid::new_v4());
        let wide_bad: Vec<u16> = bad_pipe.encode_utf16().chain(std::iter::once(0)).collect();
        let wide_sddl: Vec<u16> = "D:P(A;;GA;;;WD)"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut raw_sd = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(wide_sddl.as_ptr()),
                SDDL_REVISION_1,
                &mut raw_sd,
                None,
            )
            .expect("build Everyone SD");
        }
        let bad_sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: raw_sd.0,
            bInheritHandle: windows::Win32::Foundation::FALSE,
        };
        let bad_server = unsafe {
            CreateNamedPipeW(
                PCWSTR(wide_bad.as_ptr()),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                4096,
                4096,
                0,
                Some(&bad_sa),
            )
        };
        assert_ne!(bad_server, INVALID_HANDLE_VALUE);
        let bad_client = CoreClient::new(bad_pipe, DEFAULT_STOP_EVENT_NAME.to_string());
        let err = bad_client.call("core.ping", None).unwrap_err();
        assert!(
            matches!(err, CoreClientError::UntrustedPipeDacl { .. }),
            "expected UntrustedPipeDacl, got {err:?}"
        );
        unsafe {
            let _ = CloseHandle(bad_server);
            let _ = LocalFree(HLOCAL(raw_sd.0));
        }
    }
}
