//! Karta isolated native host executable (`karta-native-host.exe` — §1.1–1.3, §3, §5.2).
//!
//! Security & process invariants:
//! - Strictly communicates over a per-launch Win32 named pipe (`\\.\pipe\karta-host-<uuid>`)
//!   with `nMaxInstances = 1`, `PIPE_REJECT_REMOTE_CLIENTS`, and an explicit protected
//!   current-user-only SID DACL (`D:P(A;;GA;;;<USER_SID>)`).
//! - Writes ZERO bytes to `stdout` ever; prints a single readiness line
//!   (`KARTA_HOST_READY pipe=... pid=...`) and all diagnostics to `stderr`.
//! - Runs Windows UI Automation exclusively on a dedicated MTA COM thread (`karta-uia-mta`).
//! - Checks locked-PC / interactive desktop availability before every desktop action.
//! - Resolves `{{vault:key}}` 100% inside Rust, redacts all UIA text & PNG secret bboxes,
//!   and gates `debug.crash` strictly behind `--allow-test-hooks`.

mod capture;
mod ocr;
mod pipe_server;
mod rpc_dispatch;
mod session;
mod uia;
mod voice;

use crate::capture::RedactionRegistry;
use crate::pipe_server::validate_pipe_name;
use crate::rpc_dispatch::{HostConfig, RpcDispatcher};
use crate::uia::UiaWorkerHandle;
use std::io::Write as _;
use std::sync::Arc;

const DEFAULT_VAULT_NAMESPACE: &str = "karta/vault/";

/// Parses and strictly validates CLI arguments for `karta-native-host.exe`.
fn parse_cli_args<I, S>(args: I) -> Result<HostConfig, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter().skip(1);
    let mut pipe_name: Option<String> = None;
    let mut vault_namespace = DEFAULT_VAULT_NAMESPACE.to_string();
    let mut allow_test_hooks = false;

    while let Some(raw_arg) = iter.next() {
        let arg = raw_arg.as_ref();
        if arg == "--pipe" {
            let val = iter
                .next()
                .ok_or_else(|| "Missing value for required argument '--pipe'".to_string())?;
            pipe_name = Some(val.as_ref().to_string());
        } else if let Some(val) = arg.strip_prefix("--pipe=") {
            pipe_name = Some(val.to_string());
        } else if arg == "--vault-namespace" {
            let val = iter
                .next()
                .ok_or_else(|| "Missing value for '--vault-namespace'".to_string())?;
            let ns = val.as_ref().trim();
            if ns.is_empty() {
                return Err("'--vault-namespace' must not be empty".to_string());
            }
            vault_namespace = ns.to_string();
        } else if let Some(val) = arg.strip_prefix("--vault-namespace=") {
            let ns = val.trim();
            if ns.is_empty() {
                return Err("'--vault-namespace' must not be empty".to_string());
            }
            vault_namespace = ns.to_string();
        } else if arg == "--allow-test-hooks" {
            allow_test_hooks = true;
        } else {
            return Err(format!("Unknown argument: '{arg}'"));
        }
    }

    let pipe_name = pipe_name
        .ok_or_else(|| "Missing required argument: --pipe \\\\.\\pipe\\karta-host-<uuid>".to_string())?;
    validate_pipe_name(&pipe_name)?;

    Ok(HostConfig {
        pipe_name,
        vault_namespace,
        allow_test_hooks,
    })
}

fn run() -> Result<(), String> {
    let config = parse_cli_args(std::env::args())?;

    // Opt into Per-Monitor V2 DPI awareness so GetWindowRect, UIA CurrentBoundingRectangle,
    // PrintWindow/BitBlt, and SendInput share identical physical pixel coordinates.
    #[cfg(windows)]
    unsafe {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }

    let redaction = Arc::new(RedactionRegistry::new());
    let uia = UiaWorkerHandle::spawn(config.vault_namespace.clone(), Arc::clone(&redaction))?;

    #[cfg(windows)]
    {
        let sd = karta_native_addon::pipe_security::build_current_user_dacl_sd()
            .map_err(|e| format!("Failed to build current-user SID DACL security descriptor: {e}"))?;

        let mut pipe = pipe_server::win32_pipe::NamedPipeServer::create_with_sd(
            &config.pipe_name,
            sd.as_ptr(),
        )
        .map_err(|e| format!("CreateNamedPipeW('{}') failed: {e}", config.pipe_name))?;

        // Fail closed if the kernel DACL is not strictly protected current-user-only.
        let dacl_check = karta_native_addon::pipe_security::verify_pipe_dacl_by_raw_handle(
            pipe.raw_handle(),
            pipe.pipe_name(),
        )
        .map_err(|e| format!("Pipe DACL self-verification failed: {e}"))?;
        if !dacl_check.current_user_only || !dacl_check.dacl_protected {
            return Err(format!(
                "Pipe DACL self-check refused insecure pipe (sddl={}): {:?}",
                dacl_check.sddl, dacl_check.error
            ));
        }

        // Emit single readiness line to stderr AFTER pipe exists and BEFORE blocking on client.
        // ZERO stdout output ever!
        let _ = writeln!(
            std::io::stderr(),
            "KARTA_HOST_READY pipe={} pid={}",
            pipe.pipe_name(),
            std::process::id()
        );
        let _ = std::io::stderr().flush();

        let mut dispatcher = RpcDispatcher::new(config, uia, redaction);
        let serve_res = pipe.serve(|line| dispatcher.dispatch_line(line));
        dispatcher.shutdown_uia();

        serve_res.map_err(|e| format!("Named pipe server error: {e}"))?;
        Ok(())
    }

    #[cfg(not(windows))]
    {
        let _ = (config, uia, redaction);
        Err("karta-native-host is only supported on Windows".to_string())
    }
}

fn main() {
    if let Err(err) = run() {
        let _ = writeln!(std::io::stderr(), "karta-native-host error: {err}");
        let _ = std::io::stderr().flush();
        std::process::exit(2);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_cli_args() {
        let cfg = parse_cli_args([
            "karta-native-host.exe",
            "--pipe",
            r"\\.\pipe\karta-host-1234-abcd",
        ])
        .unwrap();
        assert_eq!(cfg.pipe_name, r"\\.\pipe\karta-host-1234-abcd");
        assert_eq!(cfg.vault_namespace, DEFAULT_VAULT_NAMESPACE);
        assert!(!cfg.allow_test_hooks);

        let cfg2 = parse_cli_args([
            "karta-native-host.exe",
            r"--pipe=\\.\pipe\karta-host-test_99",
            "--vault-namespace",
            "karta-eval-1/vault/",
            "--allow-test-hooks",
        ])
        .unwrap();
        assert_eq!(cfg2.pipe_name, r"\\.\pipe\karta-host-test_99");
        assert_eq!(cfg2.vault_namespace, "karta-eval-1/vault/");
        assert!(cfg2.allow_test_hooks);
    }

    #[test]
    fn rejects_invalid_cli_args() {
        assert!(parse_cli_args(["karta-native-host.exe"]).is_err());
        assert!(parse_cli_args([
            "karta-native-host.exe",
            "--pipe",
            r"\\.\pipe\evil-pipe"
        ])
        .is_err());
        assert!(parse_cli_args([
            "karta-native-host.exe",
            "--pipe",
            r"\\.\pipe\karta-host-..\escape"
        ])
        .is_err());
        assert!(parse_cli_args([
            "karta-native-host.exe",
            "--pipe",
            r"\\.\pipe\karta-host-abc",
            "--unknown-flag"
        ])
        .is_err());
    }
}
