//! Per-launch current-user SID DACL named pipe server (§1.2–1.3).
//!
//! Creates a single-instance Win32 named pipe (`\\.\pipe\karta-host-<uuid>`) with:
//! - `PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE`
//! - `PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS`
//! - `nMaxInstances = 1`
//! - Explicit `SECURITY_ATTRIBUTES` with protected current-user-only SID DACL
//!   (`D:P(A;;GA;;;<USER_SID>)`) built by `karta_native_addon::pipe_security`.
//!
//! Framing: newline-delimited (`\n`) UTF-8 JSON-RPC 2.0 with a 16 MiB message cap.
//! ZERO output is ever written to `stdout`; readiness and diagnostics go exclusively to `stderr`.

use std::io::{self, BufRead, BufReader, Read, Write};

/// Required pipe prefix for all `karta-native-host` launches.
pub const REQUIRED_PIPE_PREFIX: &str = r"\\.\pipe\karta-host-";

/// Maximum accepted JSON-RPC message length in bytes (16 MiB).
pub const MAX_RPC_MESSAGE_BYTES: usize = 16 * 1024 * 1024;

/// Maximum suffix length after `\\.\pipe\karta-host-`.
const MAX_PIPE_SUFFIX_LEN: usize = 128;

/// Outcome returned by the RPC line handler for each incoming framed message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DispatchOutcome {
    /// Send the serialized JSON-RPC response line and continue serving.
    Respond(String),
    /// Send the serialized JSON-RPC response line, flush, then cleanly shut down.
    RespondAndShutdown(String),
    /// Notification processed with no response; continue serving.
    NoResponse,
    /// Cleanly shut down without sending a response.
    Shutdown,
}

/// Strictly validates the `--pipe` CLI argument.
///
/// Rejects any pipe name that does not begin with `\\.\pipe\karta-host-`,
/// has an empty or overly long suffix, contains `..`, or contains any character
/// outside `[A-Za-z0-9_-]`.
pub fn validate_pipe_name(pipe_name: &str) -> Result<(), String> {
    if !pipe_name.starts_with(REQUIRED_PIPE_PREFIX) {
        return Err(format!(
            "Invalid pipe name: must start with '{REQUIRED_PIPE_PREFIX}'"
        ));
    }
    let suffix = &pipe_name[REQUIRED_PIPE_PREFIX.len()..];
    if suffix.is_empty() {
        return Err("Invalid pipe name: missing launch identifier after prefix".to_string());
    }
    if suffix.len() > MAX_PIPE_SUFFIX_LEN {
        return Err(format!(
            "Invalid pipe name: identifier exceeds {MAX_PIPE_SUFFIX_LEN} characters"
        ));
    }
    if suffix.contains("..") {
        return Err("Invalid pipe name: '..' sequence is forbidden".to_string());
    }
    if !suffix
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(
            "Invalid pipe name: suffix may only contain ASCII letters, digits, '-', and '_'"
                .to_string(),
        );
    }
    Ok(())
}

/// Result of reading one bounded newline-delimited message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoundedLine {
    /// Clean EOF before any bytes of a new message were read.
    Eof,
    /// Complete UTF-8 line (trailing `\r\n` or `\n` stripped).
    Line(String),
    /// Message exceeded `max_bytes` before `\n` (remainder drained to next `\n` or EOF).
    TooLarge,
}

/// Reads a single `\n`-delimited UTF-8 message without allocating beyond `max_bytes`.
pub fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<BoundedLine> {
    let mut buf: Vec<u8> = Vec::new();
    let mut exceeded = false;

    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if exceeded {
                return Ok(BoundedLine::TooLarge);
            }
            if buf.is_empty() {
                return Ok(BoundedLine::Eof);
            }
            break;
        }

        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            if !exceeded {
                if buf.len() + nl_pos > max_bytes {
                    exceeded = true;
                    buf.clear();
                } else {
                    buf.extend_from_slice(&available[..nl_pos]);
                }
            }
            reader.consume(nl_pos + 1);
            if exceeded {
                return Ok(BoundedLine::TooLarge);
            }
            break;
        }

        let chunk_len = available.len();
        if !exceeded {
            if buf.len() + chunk_len > max_bytes {
                exceeded = true;
                buf.clear();
            } else {
                buf.extend_from_slice(available);
            }
        }
        reader.consume(chunk_len);
    }

    if buf.last() == Some(&b'\r') {
        buf.pop();
    }

    String::from_utf8(buf)
        .map(BoundedLine::Line)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("Invalid UTF-8: {e}")))
}

/// Runs the newline-delimited JSON-RPC frame loop over any Read/Write transport.
/// Returns the number of non-empty messages processed (`0` indicates a 0-byte probe/disconnect).
pub fn serve_framed_stream<R, W, F>(
    reader_src: R,
    mut writer: W,
    max_bytes: usize,
    mut on_message: F,
) -> io::Result<usize>
where
    R: Read,
    W: Write,
    F: FnMut(&str) -> DispatchOutcome,
{
    let mut reader = BufReader::with_capacity(64 * 1024, reader_src);
    let mut handled: usize = 0;

    loop {
        match read_bounded_line(&mut reader, max_bytes) {
            Ok(BoundedLine::Eof) => return Ok(handled),
            Ok(BoundedLine::TooLarge) => {
                handled += 1;
                let err_resp = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": {
                        "code": -32600,
                        "message": format!(
                            "Invalid Request: message exceeds maximum size ({max_bytes} bytes)"
                        )
                    }
                })
                .to_string();
                write_framed_line(&mut writer, &err_resp)?;
            }
            Ok(BoundedLine::Line(line)) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                handled += 1;
                match on_message(trimmed) {
                    DispatchOutcome::Respond(resp) => {
                        write_framed_line(&mut writer, &resp)?;
                    }
                    DispatchOutcome::RespondAndShutdown(resp) => {
                        write_framed_line(&mut writer, &resp)?;
                        return Ok(handled);
                    }
                    DispatchOutcome::NoResponse => {}
                    DispatchOutcome::Shutdown => return Ok(handled),
                }
            }
            Err(err) if err.kind() == io::ErrorKind::InvalidData => {
                handled += 1;
                let err_resp = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": {
                        "code": -32700,
                        "message": format!("Parse error: {err}")
                    }
                })
                .to_string();
                write_framed_line(&mut writer, &err_resp)?;
            }
            Err(err) if is_pipe_disconnect(&err) => return Ok(handled),
            Err(err) => return Err(err),
        }
    }
}

fn write_framed_line<W: Write>(writer: &mut W, payload: &str) -> io::Result<()> {
    writer.write_all(payload.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn is_pipe_disconnect(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::BrokenPipe
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionAborted
            | io::ErrorKind::UnexpectedEof
    ) || matches!(err.raw_os_error(), Some(109) | Some(232) | Some(233))
}

#[cfg(windows)]
pub mod win32_pipe {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_BROKEN_PIPE, ERROR_NO_DATA, ERROR_PIPE_CONNECTED,
        ERROR_PIPE_NOT_CONNECTED, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows::Win32::Security::SECURITY_ATTRIBUTES;
    use windows::Win32::Storage::FileSystem::{
        FlushFileBuffers, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
    };
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };

    const PIPE_BUFFER_BYTES: u32 = 65_536;

    /// Owned Win32 named pipe server handle with automatic disconnect & close on Drop.
    pub struct NamedPipeServer {
        handle: HANDLE,
        pipe_name: String,
        connected: bool,
    }

    // SAFETY: Win32 named pipe kernel HANDLEs are process-wide and safe to move between threads.
    unsafe impl Send for NamedPipeServer {}

    impl NamedPipeServer {
        /// Creates a single-instance Win32 named pipe with an explicit current-user-only DACL.
        ///
        /// `security_descriptor_ptr` MUST point to a valid Win32 `SECURITY_DESCRIPTOR`
        /// (e.g., produced by `karta_native_addon::pipe_security::build_current_user_dacl_sd()`),
        /// kept alive for the duration of `CreateNamedPipeW`.
        pub fn create_with_sd(
            pipe_name: &str,
            security_descriptor_ptr: *mut std::ffi::c_void,
        ) -> io::Result<Self> {
            validate_pipe_name(pipe_name)
                .map_err(|msg| io::Error::new(io::ErrorKind::InvalidInput, msg))?;

            if security_descriptor_ptr.is_null() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "SECURITY_DESCRIPTOR pointer must not be null",
                ));
            }

            let wide_name: Vec<u16> = OsStr::new(pipe_name)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();

            let sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: security_descriptor_ptr,
                bInheritHandle: false.into(),
            };

            let handle = unsafe {
                CreateNamedPipeW(
                    PCWSTR(wide_name.as_ptr()),
                    PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                    1, // nMaxInstances = 1 (single client per launch)
                    PIPE_BUFFER_BYTES,
                    PIPE_BUFFER_BYTES,
                    0,
                    Some(&sa),
                )
            };

            if handle == INVALID_HANDLE_VALUE || handle.is_invalid() {
                return Err(io::Error::last_os_error());
            }

            Ok(Self {
                handle,
                pipe_name: pipe_name.to_string(),
                connected: false,
            })
        }

        pub fn pipe_name(&self) -> &str {
            &self.pipe_name
        }

        pub fn raw_handle(&self) -> isize {
            self.handle.0 as isize
        }

        /// Blocks until the single local client connects to this named pipe.
        /// Returns `Ok(false)` if a zero-byte probe connected and already disconnected
        /// (`ERROR_NO_DATA`) before `ConnectNamedPipe` ran.
        pub fn wait_for_client(&mut self) -> io::Result<bool> {
            let res = unsafe { ConnectNamedPipe(self.handle, None) };
            match res {
                Ok(()) => {
                    self.connected = true;
                    Ok(true)
                }
                Err(_) => {
                    let err = unsafe { GetLastError() };
                    if err == ERROR_PIPE_CONNECTED {
                        // Client connected between CreateNamedPipeW and ConnectNamedPipe.
                        self.connected = true;
                        Ok(true)
                    } else if err == ERROR_NO_DATA {
                        // A probe client (e.g., GetNamedSecurityInfoW DACL check) connected
                        // and closed before ConnectNamedPipe executed.
                        unsafe {
                            let _ = DisconnectNamedPipe(self.handle);
                        }
                        self.connected = false;
                        Ok(false)
                    } else {
                        Err(io::Error::from_raw_os_error(err.0 as i32))
                    }
                }
            }
        }

        /// Serves JSON-RPC requests until the RPC client disconnects or sends `host.shutdown`.
        ///
        /// Ignores zero-byte pre-RPC security probes (such as `GetNamedSecurityInfoW` /
        /// `READ_CONTROL` DACL checks performed before `net.connect`) by calling
        /// `DisconnectNamedPipe` and re-waiting for the real single client.
        pub fn serve<F>(&mut self, mut on_message: F) -> io::Result<()>
        where
            F: FnMut(&str) -> DispatchOutcome,
        {
            const MAX_ZERO_BYTE_PROBES: usize = 8;
            let mut probes = 0usize;

            loop {
                if !self.connected && !self.wait_for_client()? {
                    if probes < MAX_ZERO_BYTE_PROBES {
                        probes += 1;
                        continue;
                    }
                    return Ok(());
                }
                let reader_handle = PipeHandleIo(self.handle);
                let writer_handle = PipeHandleIo(self.handle);
                let handled = serve_framed_stream(
                    reader_handle,
                    writer_handle,
                    MAX_RPC_MESSAGE_BYTES,
                    &mut on_message,
                )?;

                if handled == 0 && probes < MAX_ZERO_BYTE_PROBES {
                    probes += 1;
                    unsafe {
                        let _ = DisconnectNamedPipe(self.handle);
                    }
                    self.connected = false;
                    continue;
                }
                return Ok(());
            }
        }
    }

    impl Drop for NamedPipeServer {
        fn drop(&mut self) {
            if !self.handle.is_invalid() && self.handle != INVALID_HANDLE_VALUE {
                unsafe {
                    if self.connected {
                        let _ = FlushFileBuffers(self.handle);
                        let _ = DisconnectNamedPipe(self.handle);
                    }
                    let _ = CloseHandle(self.handle);
                }
                self.handle = INVALID_HANDLE_VALUE;
            }
        }
    }

    /// Non-owning `Read`/`Write` adapter over a connected Win32 pipe `HANDLE`.
    struct PipeHandleIo(HANDLE);

    impl Read for PipeHandleIo {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if buf.is_empty() {
                return Ok(0);
            }
            let mut bytes_read: u32 = 0;
            let res = unsafe { ReadFile(self.0, Some(buf), Some(&mut bytes_read), None) };
            match res {
                Ok(()) => Ok(bytes_read as usize),
                Err(_) => {
                    let err = unsafe { GetLastError() };
                    if err == ERROR_BROKEN_PIPE
                        || err == ERROR_PIPE_NOT_CONNECTED
                        || err == ERROR_NO_DATA
                    {
                        Ok(0)
                    } else {
                        Err(io::Error::from_raw_os_error(err.0 as i32))
                    }
                }
            }
        }
    }

    impl Write for PipeHandleIo {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if buf.is_empty() {
                return Ok(0);
            }
            let mut written: u32 = 0;
            let res = unsafe { WriteFile(self.0, Some(buf), Some(&mut written), None) };
            match res {
                Ok(()) => Ok(written as usize),
                Err(_) => {
                    let err = unsafe { GetLastError() };
                    Err(io::Error::from_raw_os_error(err.0 as i32))
                }
            }
        }

        fn flush(&mut self) -> io::Result<()> {
            unsafe { FlushFileBuffers(self.0) }.map_err(|_| io::Error::last_os_error())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn validates_strict_pipe_names() {
        assert!(
            validate_pipe_name(r"\\.\pipe\karta-host-550e8400-e29b-41d4-a716-446655440000").is_ok()
        );
        assert!(validate_pipe_name(r"\\.\pipe\karta-host-test_123").is_ok());

        // Reject missing/wrong prefixes
        assert!(validate_pipe_name(r"\\.\pipe\other-123").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\karta-host-").is_err());
        assert!(validate_pipe_name(r"karta-host-123").is_err());
        assert!(validate_pipe_name(r"\\remote\pipe\karta-host-123").is_err());

        // Reject path traversal & invalid chars
        assert!(validate_pipe_name(r"\\.\pipe\karta-host-..\evil").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\karta-host-a..b").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\karta-host-a/b").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\karta-host-a\b").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\karta-host-a b").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\karta-host-a;b").is_err());
        assert!(validate_pipe_name(&format!(
            r"\\.\pipe\karta-host-{}",
            "a".repeat(129)
        ))
        .is_err());
    }

    #[test]
    fn reads_bounded_lines_and_enforces_size_limit() {
        let data = b"{\"a\":1}\r\n{\"b\":2}\n";
        let mut cursor = BufReader::new(Cursor::new(&data[..]));
        assert_eq!(
            read_bounded_line(&mut cursor, 64).unwrap(),
            BoundedLine::Line("{\"a\":1}".to_string())
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 64).unwrap(),
            BoundedLine::Line("{\"b\":2}".to_string())
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 64).unwrap(),
            BoundedLine::Eof
        );

        let oversized = b"12345678901234567890\nok\n";
        let mut cursor2 = BufReader::new(Cursor::new(&oversized[..]));
        assert_eq!(
            read_bounded_line(&mut cursor2, 10).unwrap(),
            BoundedLine::TooLarge
        );
        assert_eq!(
            read_bounded_line(&mut cursor2, 10).unwrap(),
            BoundedLine::Line("ok".to_string())
        );
    }

    #[test]
    fn serve_framed_stream_handles_requests_oversized_and_shutdown() {
        let input = b"{\"id\":1}\n12345678901234567890123456789012\n{\"id\":2,\"stop\":true}\n{\"id\":3}\n";
        let mut output: Vec<u8> = Vec::new();
        let mut seen = Vec::new();

        serve_framed_stream(Cursor::new(&input[..]), &mut output, 24, |line| {
            seen.push(line.to_string());
            if line.contains("stop") {
                DispatchOutcome::RespondAndShutdown(r#"{"jsonrpc":"2.0","id":2,"result":{"ok":true}}"#.to_string())
            } else {
                DispatchOutcome::Respond(r#"{"jsonrpc":"2.0","id":1,"result":{"ok":true}}"#.to_string())
            }
        })
        .unwrap();

        assert_eq!(seen.len(), 2);
        let out_str = String::from_utf8(output).unwrap();
        let lines: Vec<&str> = out_str.lines().collect();
        assert_eq!(lines.len(), 3); // id:1, TooLarge -32600, id:2 (and id:3 ignored after shutdown)
        assert!(lines[1].contains("-32600"));
    }

    #[cfg(windows)]
    #[test]
    fn live_named_pipe_enforces_current_user_dacl_and_roundtrips_jsonrpc() {
        use std::fs::OpenOptions;
        use std::io::{BufRead, BufReader, Write};
        use std::thread;

        let pipe_name = format!(r"\\.\pipe\karta-host-ut-{}", uuid::Uuid::new_v4());
        let sd = karta_native_addon::pipe_security::build_current_user_dacl_sd()
            .expect("build current user DACL SD");
        let mut server =
            win32_pipe::NamedPipeServer::create_with_sd(&pipe_name, sd.as_ptr())
                .expect("create named pipe server");

        // Verify live kernel DACL by raw server handle AND via GetNamedSecurityInfoW path probe.
        let verify_handle = karta_native_addon::pipe_security::verify_pipe_dacl_by_raw_handle(
            server.raw_handle(),
            &pipe_name,
        )
        .expect("verify live pipe DACL by raw handle");
        assert!(
            verify_handle.current_user_only,
            "pipe DACL must be current-user only: {:?} (sddl={})",
            verify_handle.error, verify_handle.sddl
        );
        assert!(
            verify_handle.dacl_protected,
            "pipe DACL must be SE_DACL_PROTECTED"
        );
        assert_eq!(
            verify_handle.allowed_sids,
            vec![verify_handle.current_user_sid.clone()]
        );

        let server_thread = thread::spawn(move || {
            server
                .serve(|line| {
                    if line.contains("host.shutdown") {
                        DispatchOutcome::RespondAndShutdown(
                            r#"{"jsonrpc":"2.0","id":2,"result":{"ok":true,"shuttingDown":true}}"#
                                .to_string(),
                        )
                    } else {
                        DispatchOutcome::Respond(
                            r#"{"jsonrpc":"2.0","id":1,"result":{"ok":true}}"#.to_string(),
                        )
                    }
                })
                .expect("serve named pipe");
        });

        // Pre-connect DACL probe by pipe path (verifies 0-byte probe doesn't kill server!).
        let verify_path =
            karta_native_addon::pipe_security::verify_pipe_dacl_is_current_user_only(&pipe_name)
                .expect("verify live pipe DACL by path");
        assert!(
            verify_path.current_user_only,
            "path DACL check failed: {:?} (sddl={})",
            verify_path.error, verify_path.sddl
        );
        assert!(verify_path.dacl_protected);

        let mut client = {
            let mut opened = None;
            for _ in 0..40 {
                match OpenOptions::new().read(true).write(true).open(&pipe_name) {
                    Ok(f) => {
                        opened = Some(f);
                        break;
                    }
                    Err(e) if e.raw_os_error() == Some(231) => {
                        thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(e) => panic!("connect to local named pipe failed: {e}"),
                }
            }
            opened.expect("connect to local named pipe after DACL probe")
        };

        writeln!(client, r#"{{"jsonrpc":"2.0","id":1,"method":"host.ping"}}"#).unwrap();
        client.flush().unwrap();

        let mut reader = BufReader::new(client.try_clone().unwrap());
        let mut resp1 = String::new();
        reader.read_line(&mut resp1).unwrap();
        assert!(resp1.contains(r#""id":1"#));
        assert!(resp1.contains(r#""ok":true"#));

        writeln!(
            client,
            r#"{{"jsonrpc":"2.0","id":2,"method":"host.shutdown"}}"#
        )
        .unwrap();
        client.flush().unwrap();

        let mut resp2 = String::new();
        reader.read_line(&mut resp2).unwrap();
        assert!(resp2.contains(r#""shuttingDown":true"#));

        drop(reader);
        drop(client);
        server_thread.join().expect("server thread exited cleanly");
    }
}
