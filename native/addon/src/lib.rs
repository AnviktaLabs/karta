//! Karta in-process native addon (`karta-native-addon`).
//!
//! Built as BOTH:
//! - `rlib` consumed directly by `karta-native-host` (zero code duplication for
//!   `vault`, `redact`, `sandbox`, and `pipe_security`), and
//! - `cdylib` (`karta_native_addon.dll` -> `native/addon/karta-native.node`) loaded
//!   in-process by Node.js via `napi-rs`.

pub mod kill_switch;
pub mod pipe_security;
pub mod redact;
pub mod sandbox;
pub mod vault;

/// Crate version string.
pub fn addon_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(feature = "napi-bindings")]
#[allow(dead_code)]
mod napi_exports {
    use super::{kill_switch, pipe_security, redact, sandbox, vault};
    use napi::bindgen_prelude::{AsyncTask, Buffer, Error as NapiError, Result, Status};
    use napi::{Env, Task};
    use napi_derive::napi;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};

    fn to_napi_err<E: std::fmt::Display>(err: E) -> NapiError {
        NapiError::new(Status::GenericFailure, err.to_string())
    }

    // ------------------------------------------------------------------------
    // Global JobObject Handle Registry (for function-based jobCreate/jobClose API)
    // ------------------------------------------------------------------------

    static NEXT_JOB_ID: AtomicU32 = AtomicU32::new(1);

    fn job_registry() -> &'static Mutex<HashMap<u32, sandbox::JobObject>> {
        static REGISTRY: OnceLock<Mutex<HashMap<u32, sandbox::JobObject>>> = OnceLock::new();
        REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
    }

    static NEXT_STOP_EVENT_ID: AtomicU32 = AtomicU32::new(1);

    fn stop_event_registry() -> &'static Mutex<HashMap<u32, Arc<kill_switch::StopEvent>>> {
        static REGISTRY: OnceLock<Mutex<HashMap<u32, Arc<kill_switch::StopEvent>>>> =
            OnceLock::new();
        REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
    }

    static NEXT_PIPE_SERVER_ID: AtomicU32 = AtomicU32::new(1);

    fn pipe_server_registry(
    ) -> &'static Mutex<HashMap<u32, Arc<pipe_security::SecureNamedPipeServer>>> {
        static REGISTRY: OnceLock<Mutex<HashMap<u32, Arc<pipe_security::SecureNamedPipeServer>>>> =
            OnceLock::new();
        REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn get_pipe_server(server_id: u32) -> Result<Arc<pipe_security::SecureNamedPipeServer>> {
        let map = pipe_server_registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.get(&server_id)
            .cloned()
            .ok_or_else(|| to_napi_err("Named pipe server handle is closed"))
    }

    fn get_stop_event(handle_id: u32) -> Result<Arc<kill_switch::StopEvent>> {
        let map = stop_event_registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.get(&handle_id)
            .cloned()
            .ok_or_else(|| to_napi_err(kill_switch::KillSwitchError::EventClosed))
    }

    fn to_job_limits(limits: Option<&JsJobObjectLimits>) -> sandbox::JobObjectLimits {
        sandbox::JobObjectLimits {
            active_process_limit: limits.and_then(|l| l.active_process_limit),
            memory_limit_bytes: limits
                .and_then(|l| l.memory_limit_bytes)
                .filter(|v| v.is_finite() && *v > 0.0)
                .map(|v| v as u64),
        }
    }

    // ------------------------------------------------------------------------
    // N-API Data Transfer Objects
    // ------------------------------------------------------------------------

    #[napi(object)]
    pub struct JsVaultEntryMeta {
        pub key: String,
        pub kind: String,
        pub allowed_targets: Vec<String>,
        pub created_at: String,
        pub updated_at: String,
        pub namespace: String,
    }

    impl From<vault::VaultEntryMeta> for JsVaultEntryMeta {
        fn from(m: vault::VaultEntryMeta) -> Self {
            Self {
                key: m.key,
                kind: m.kind.as_str().to_string(),
                allowed_targets: m.allowed_targets,
                created_at: m.created_at,
                updated_at: m.updated_at,
                namespace: m.namespace,
            }
        }
    }

    #[napi(object)]
    pub struct JsVaultResolutionResult {
        pub allowed: bool,
        pub key: String,
        pub target: String,
        pub value: Option<String>,
        pub matched_binding: Option<String>,
        pub reason: Option<String>,
        pub error: Option<String>,
    }

    #[napi(object)]
    pub struct JsSecretPair {
        pub key: String,
        pub value: String,
    }

    #[napi(object)]
    pub struct JsRedactedTextResult {
        pub text: String,
        pub redacted_count: u32,
        pub matched_keys: Vec<String>,
    }

    #[napi(object)]
    pub struct JsRedactionBox {
        pub x: f64,
        pub y: f64,
        pub width: f64,
        pub height: f64,
        pub padding: Option<f64>,
    }

    #[napi(object)]
    pub struct JsJobObjectLimits {
        pub active_process_limit: Option<u32>,
        pub memory_limit_bytes: Option<f64>,
    }

    #[napi(object)]
    pub struct JsSandboxRunOptions {
        pub cwd: Option<String>,
        pub timeout_ms: Option<f64>,
        pub env: Option<HashMap<String, String>>,
        pub inherit_env: Option<bool>,
        pub max_memory_bytes: Option<f64>,
        pub max_processes: Option<u32>,
        pub max_output_bytes: Option<u32>,
    }

    #[napi(object)]
    pub struct JsSandboxRunResult {
        pub exit_code: Option<i32>,
        pub stdout: String,
        pub stderr: String,
        pub timed_out: bool,
        pub restricted_token_used: bool,
        pub job_object_used: bool,
        pub duration_ms: f64,
        pub pid: Option<u32>,
        pub error: Option<String>,
    }

    #[napi(object)]
    pub struct JsPipeDaclVerificationResult {
        pub pipe_path: String,
        pub current_user_sid: String,
        pub allowed_sids: Vec<String>,
        pub current_user_only: bool,
        pub dacl_protected: bool,
        pub ace_count: u32,
        pub sddl: String,
        pub error: Option<String>,
    }

    impl From<pipe_security::PipeDaclVerification> for JsPipeDaclVerificationResult {
        fn from(res: pipe_security::PipeDaclVerification) -> Self {
            Self {
                pipe_path: res.pipe_path,
                current_user_sid: res.current_user_sid,
                allowed_sids: res.allowed_sids,
                current_user_only: res.current_user_only,
                dacl_protected: res.dacl_protected,
                ace_count: res.ace_count,
                sddl: res.sddl,
                error: res.error,
            }
        }
    }

    #[napi(object)]
    pub struct JsPipeServerEvent {
        pub kind: String,
        pub conn_id: u32,
        pub payload: Option<String>,
    }

    impl From<pipe_security::PipeServerEvent> for JsPipeServerEvent {
        fn from(ev: pipe_security::PipeServerEvent) -> Self {
            Self {
                kind: ev.kind.as_str().to_string(),
                conn_id: ev.conn_id,
                payload: ev.payload,
            }
        }
    }

    // ------------------------------------------------------------------------
    // General
    // ------------------------------------------------------------------------

    #[napi]
    pub fn addon_version() -> String {
        super::addon_version().to_string()
    }

    // ------------------------------------------------------------------------
    // Vault Exports (DPAPI + Windows Credential Manager + Domain/App Binding)
    // ------------------------------------------------------------------------

    #[napi]
    pub fn vault_set_secret(
        namespace: Option<String>,
        key: String,
        value: String,
        allowed_targets: Vec<String>,
    ) -> Result<JsVaultEntryMeta> {
        let meta = vault::set_secret(namespace.as_deref(), &key, &value, &allowed_targets)
            .map_err(to_napi_err)?;
        Ok(meta.into())
    }

    #[napi]
    pub fn vault_delete_secret(namespace: Option<String>, key: String) -> Result<bool> {
        vault::delete_secret(namespace.as_deref(), &key).map_err(to_napi_err)
    }

    #[napi]
    pub fn vault_list_entries(namespace: Option<String>) -> Result<Vec<JsVaultEntryMeta>> {
        let entries = vault::list_entries(namespace.as_deref()).map_err(to_napi_err)?;
        Ok(entries.into_iter().map(Into::into).collect())
    }

    #[napi]
    pub fn vault_resolve_for_target(
        namespace: Option<String>,
        key: String,
        target: String,
    ) -> JsVaultResolutionResult {
        match vault::resolve_for_target(namespace.as_deref(), &key, &target) {
            vault::VaultResolutionOutcome::Allowed(res) => JsVaultResolutionResult {
                allowed: true,
                key: res.key,
                target: res.target,
                value: Some(res.value.as_str().to_string()),
                matched_binding: Some(res.matched_binding),
                reason: None,
                error: None,
            },
            vault::VaultResolutionOutcome::Denied {
                key,
                target,
                reason,
                error,
            } => JsVaultResolutionResult {
                allowed: false,
                key,
                target,
                value: None,
                matched_binding: None,
                reason: Some(reason.as_str().to_string()),
                error: Some(error),
            },
        }
    }

    #[napi]
    pub fn vault_set_api_key(
        namespace: Option<String>,
        provider: String,
        api_key: String,
    ) -> Result<JsVaultEntryMeta> {
        let meta =
            vault::set_api_key(namespace.as_deref(), &provider, &api_key).map_err(to_napi_err)?;
        Ok(meta.into())
    }

    #[napi]
    pub fn vault_get_api_key(
        namespace: Option<String>,
        provider: String,
    ) -> Result<Option<String>> {
        let val = vault::get_api_key(namespace.as_deref(), &provider).map_err(to_napi_err)?;
        Ok(val.map(|z| z.as_str().to_string()))
    }

    #[napi]
    pub fn vault_delete_api_key(namespace: Option<String>, provider: String) -> Result<bool> {
        vault::delete_api_key(namespace.as_deref(), &provider).map_err(to_napi_err)
    }

    #[napi]
    pub fn vault_has_key(namespace: Option<String>, key: String) -> Result<bool> {
        let has_secret = vault::has_key(namespace.as_deref(), &key).map_err(to_napi_err)?;
        if has_secret {
            return Ok(true);
        }
        vault::has_api_key(namespace.as_deref(), &key).map_err(to_napi_err)
    }

    #[napi]
    pub fn vault_purge_namespace(namespace: String) -> Result<u32> {
        let count = vault::purge_namespace(&namespace).map_err(to_napi_err)?;
        Ok(count as u32)
    }

    #[napi]
    pub fn parse_vault_templates(input: String) -> Vec<String> {
        vault::parse_vault_templates(&input)
    }

    // ------------------------------------------------------------------------
    // Redaction Exports (Text & PNG Bounding-Box Blackout)
    // ------------------------------------------------------------------------

    #[napi]
    pub fn redact_text(text: String, secrets: Vec<JsSecretPair>) -> JsRedactedTextResult {
        let pairs: Vec<(String, String)> = secrets
            .into_iter()
            .map(|pair| (pair.key, pair.value))
            .collect();
        let res = redact::redact_text_detailed(&text, &pairs);
        JsRedactedTextResult {
            text: res.text,
            redacted_count: res.redacted_count as u32,
            matched_keys: res.matched_keys,
        }
    }

    #[napi]
    pub fn redact_png_bboxes(
        png_bytes: Buffer,
        bboxes: Vec<JsRedactionBox>,
    ) -> Result<Buffer> {
        let rust_boxes: Vec<redact::RedactionBox> = bboxes
            .into_iter()
            .map(|b| redact::RedactionBox {
                x: b.x,
                y: b.y,
                width: b.width,
                height: b.height,
                padding: b.padding,
            })
            .collect();
        let out = redact::redact_png_bboxes(png_bytes.as_ref(), &rust_boxes).map_err(to_napi_err)?;
        Ok(Buffer::from(out))
    }

    // ------------------------------------------------------------------------
    // Job Object Exports (Class + Function-ID API)
    // ------------------------------------------------------------------------

    #[napi]
    pub struct JobObjectHandle {
        inner: Option<sandbox::JobObject>,
    }

    #[napi]
    impl JobObjectHandle {
        #[napi(constructor)]
        pub fn new(limits: Option<JsJobObjectLimits>) -> Result<Self> {
            let rust_limits = to_job_limits(limits.as_ref());
            let job = sandbox::JobObject::with_limits(&rust_limits).map_err(to_napi_err)?;
            Ok(Self { inner: Some(job) })
        }

        #[napi]
        pub fn assign_pid(&self, pid: u32) -> Result<()> {
            let job = self
                .inner
                .as_ref()
                .ok_or_else(|| to_napi_err(sandbox::SandboxError::JobClosed))?;
            job.assign_pid(pid).map_err(to_napi_err)
        }

        #[napi]
        pub fn terminate(&self, exit_code: Option<u32>) -> Result<()> {
            let job = self
                .inner
                .as_ref()
                .ok_or_else(|| to_napi_err(sandbox::SandboxError::JobClosed))?;
            job.terminate(exit_code.unwrap_or(1)).map_err(to_napi_err)
        }

        #[napi]
        pub fn close(&mut self) -> bool {
            self.inner.take().is_some_and(|job| job.close())
        }

        #[napi(getter)]
        pub fn is_closed(&self) -> bool {
            self.inner.is_none()
        }
    }

    #[napi]
    pub fn job_create(limits: Option<JsJobObjectLimits>) -> Result<u32> {
        let rust_limits = to_job_limits(limits.as_ref());
        let job = sandbox::JobObject::with_limits(&rust_limits).map_err(to_napi_err)?;
        let id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
        let mut map = job_registry().lock().unwrap_or_else(|e| e.into_inner());
        map.insert(id, job);
        Ok(id)
    }

    #[napi]
    pub fn job_assign_pid(handle_id: u32, pid: u32) -> Result<()> {
        let map = job_registry().lock().unwrap_or_else(|e| e.into_inner());
        let job = map
            .get(&handle_id)
            .ok_or_else(|| to_napi_err(sandbox::SandboxError::JobClosed))?;
        job.assign_pid(pid).map_err(to_napi_err)
    }

    #[napi]
    pub fn job_terminate(handle_id: u32, exit_code: Option<u32>) -> Result<()> {
        let map = job_registry().lock().unwrap_or_else(|e| e.into_inner());
        let job = map
            .get(&handle_id)
            .ok_or_else(|| to_napi_err(sandbox::SandboxError::JobClosed))?;
        job.terminate(exit_code.unwrap_or(1)).map_err(to_napi_err)
    }

    #[napi]
    pub fn job_close(handle_id: u32) -> bool {
        let mut map = job_registry().lock().unwrap_or_else(|e| e.into_inner());
        map.remove(&handle_id).is_some_and(|job| job.close())
    }

    // ------------------------------------------------------------------------
    // Restricted Token + Job Object Sandbox Exports
    // ------------------------------------------------------------------------

    #[napi]
    pub fn run_sandboxed(
        cmd: String,
        args: Vec<String>,
        opts: Option<JsSandboxRunOptions>,
    ) -> Result<JsSandboxRunResult> {
        let rust_opts = match opts {
            Some(o) => sandbox::SandboxOptions {
                cwd: o.cwd,
                timeout_ms: o
                    .timeout_ms
                    .filter(|v| v.is_finite() && *v > 0.0)
                    .map(|v| v as u64)
                    .unwrap_or(sandbox::DEFAULT_TIMEOUT_MS),
                env: o.env,
                inherit_env: o.inherit_env.unwrap_or(false),
                max_memory_bytes: o
                    .max_memory_bytes
                    .filter(|v| v.is_finite() && *v > 0.0)
                    .map(|v| v as u64),
                max_processes: o.max_processes,
                max_output_bytes: o
                    .max_output_bytes
                    .map(|v| v as usize)
                    .unwrap_or(sandbox::DEFAULT_MAX_OUTPUT_BYTES),
            },
            None => sandbox::SandboxOptions::default(),
        };

        let res = sandbox::run_sandboxed(&cmd, &args, &rust_opts).map_err(to_napi_err)?;
        Ok(JsSandboxRunResult {
            exit_code: res.exit_code,
            stdout: res.stdout,
            stderr: res.stderr,
            timed_out: res.timed_out,
            restricted_token_used: res.restricted_token_used,
            job_object_used: res.job_object_used,
            duration_ms: res.duration_ms as f64,
            pid: res.pid,
            error: res.error,
        })
    }

    // ------------------------------------------------------------------------
    // Named Pipe Security Exports
    // ------------------------------------------------------------------------

    #[napi]
    pub fn current_user_sid() -> Result<String> {
        pipe_security::current_user_sid_string().map_err(to_napi_err)
    }

    #[napi]
    pub fn current_user_dacl_sddl() -> Result<String> {
        pipe_security::current_user_dacl_sddl().map_err(to_napi_err)
    }

    #[napi]
    pub fn verify_pipe_dacl(pipe_path: String) -> Result<JsPipeDaclVerificationResult> {
        let res =
            pipe_security::verify_pipe_dacl_is_current_user_only(&pipe_path).map_err(to_napi_err)?;
        Ok(res.into())
    }

    #[napi]
    pub fn set_pipe_dacl_current_user_only(
        pipe_path: String,
    ) -> Result<JsPipeDaclVerificationResult> {
        let res =
            pipe_security::set_pipe_dacl_current_user_only(&pipe_path).map_err(to_napi_err)?;
        Ok(res.into())
    }

    // ------------------------------------------------------------------------
    // Secure Named Pipe Server Exports (Tauri <-> Core IPC, §1.3)
    // ------------------------------------------------------------------------

    pub struct WaitPipeEventsTask {
        server: Arc<pipe_security::SecureNamedPipeServer>,
        timeout_ms: u32,
    }

    #[napi]
    impl Task for WaitPipeEventsTask {
        type Output = Vec<pipe_security::PipeServerEvent>;
        type JsValue = Vec<JsPipeServerEvent>;

        fn compute(&mut self) -> Result<Self::Output> {
            Ok(self.server.wait_events(self.timeout_ms))
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(output.into_iter().map(Into::into).collect())
        }
    }

    #[napi]
    pub fn pipe_server_create(pipe_path: String) -> Result<u32> {
        let server =
            Arc::new(pipe_security::SecureNamedPipeServer::start(&pipe_path).map_err(to_napi_err)?);
        let id = NEXT_PIPE_SERVER_ID.fetch_add(1, Ordering::Relaxed);
        let mut map = pipe_server_registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(id, server);
        Ok(id)
    }

    #[napi]
    pub fn pipe_server_poll(server_id: u32) -> Result<Vec<JsPipeServerEvent>> {
        let server = get_pipe_server(server_id)?;
        Ok(server.poll_events().into_iter().map(Into::into).collect())
    }

    #[napi]
    pub fn pipe_server_wait_events(
        server_id: u32,
        timeout_ms: u32,
    ) -> Result<AsyncTask<WaitPipeEventsTask>> {
        let server = get_pipe_server(server_id)?;
        Ok(AsyncTask::new(WaitPipeEventsTask { server, timeout_ms }))
    }

    #[napi]
    pub fn pipe_server_send(server_id: u32, conn_id: u32, line: String) -> Result<bool> {
        let server = get_pipe_server(server_id)?;
        server.send_line(conn_id, &line).map_err(to_napi_err)
    }

    #[napi]
    pub fn pipe_server_broadcast(server_id: u32, line: String) -> Result<u32> {
        let server = get_pipe_server(server_id)?;
        Ok(server.broadcast_line(&line) as u32)
    }

    #[napi]
    pub fn pipe_server_client_count(server_id: u32) -> Result<u32> {
        let server = get_pipe_server(server_id)?;
        Ok(server.connected_client_count() as u32)
    }

    #[napi]
    pub fn pipe_server_close(server_id: u32) -> bool {
        let server = {
            let mut map = pipe_server_registry()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.remove(&server_id)
        };
        server.is_some_and(|s| s.close())
    }

    // ------------------------------------------------------------------------
    // Kill Switch & Named Stop Event Exports (§1.3, §5.5)
    // ------------------------------------------------------------------------

    #[napi]
    pub fn create_stop_event(name: String) -> Result<u32> {
        let event = Arc::new(kill_switch::create_stop_event(&name).map_err(to_napi_err)?);
        let id = NEXT_STOP_EVENT_ID.fetch_add(1, Ordering::Relaxed);
        let mut map = stop_event_registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(id, event);
        Ok(id)
    }

    #[napi]
    pub fn signal_stop_event(name: String) -> Result<()> {
        kill_switch::signal_stop_event(&name).map_err(to_napi_err)
    }

    #[napi]
    pub fn reset_stop_event(handle_id: u32) -> Result<()> {
        let event = get_stop_event(handle_id)?;
        event.reset().map_err(to_napi_err)
    }

    #[napi]
    pub fn wait_stop_event(handle_id: u32, timeout_ms: u32) -> Result<bool> {
        let event = get_stop_event(handle_id)?;
        kill_switch::wait_stop_event(&event, timeout_ms).map_err(to_napi_err)
    }

    #[napi]
    pub fn close_stop_event(handle_id: u32) -> bool {
        let event = {
            let mut map = stop_event_registry()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.remove(&handle_id)
        };
        event.is_some_and(|ev| ev.close())
    }

    #[napi]
    pub fn verify_stop_event_dacl(name: String) -> Result<JsPipeDaclVerificationResult> {
        let res = kill_switch::verify_stop_event_dacl(&name).map_err(to_napi_err)?;
        Ok(res.into())
    }

    #[napi]
    pub fn terminate_process_by_pid(pid: u32, exit_code: Option<u32>) -> Result<bool> {
        kill_switch::terminate_process_by_pid(pid, exit_code.unwrap_or(1)).map_err(to_napi_err)
    }

    #[napi]
    pub fn is_process_alive(pid: u32) -> Result<bool> {
        kill_switch::is_process_alive(pid).map_err(to_napi_err)
    }

    #[napi]
    pub fn wait_for_process_exit(pid: u32, timeout_ms: u32) -> Result<bool> {
        kill_switch::wait_for_process_exit(pid, timeout_ms).map_err(to_napi_err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_crate_version() {
        assert_eq!(addon_version(), "0.0.1");
    }
}
