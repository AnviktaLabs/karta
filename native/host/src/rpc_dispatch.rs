//! JSON-RPC 2.0 dispatcher for `karta-native-host.exe` (§1.1–1.3, §3, §5.2).
//!
//! Enforces:
//! - Strict JSON-RPC 2.0 request validation matching `packages/shared/src/rpc.ts`.
//! - Locked-PC refusal (`-32010` + exact Hinglish reply) before EVERY desktop UIA/input/capture action.
//! - Zero raw secrets in RPC requests/responses/errors (`vault.register_redaction_key` fetches
//!   secrets directly from Rust DPAPI/Credential Manager vault).
//! - `debug.crash` strictly gated by `--allow-test-hooks` (otherwise `-32601 Method not found`).

use crate::capture::{
    capture_screenshot, BoundingBox, CaptureRequest, RedactionBoxInput, RedactionRegistry,
};
use crate::ocr::{
    check_language_pack as ocr_check_language_pack, recognize as ocr_recognize,
    OcrRecognizeRequest, RPC_ERR_OCR_FAILED,
};
use crate::pipe_server::DispatchOutcome;
use crate::session::{
    check_session_state, DesktopSessionState, LOCKED_PC_MESSAGE_HINGLISH, RPC_ERR_PC_LOCKED,
};
use crate::uia::{
    ElementSelector, KeyParams, ObserveParams, SelectParams, TypeParams, UiaError, UiaWorkerHandle,
    WindowSelector, DEFAULT_MAX_DEPTH, DEFAULT_MAX_ELEMENTS, RPC_ERR_UIA_ACTION_FAILED,
    RPC_ERR_VAULT_BINDING_REFUSED,
};
use crate::voice::asr::AsrBackend;
use crate::voice::capture::{
    capture_mic, decode_audio_input, list_devices as voice_list_devices, CaptureMicRequest,
    DEFAULT_TARGET_SAMPLE_RATE,
};
use crate::voice::lifecycle::{VoiceConfigureParams, VoiceManager, VoiceUnloadComponent};
use crate::voice::tts::TtsSpeakRequest;
use crate::voice::vad::VadOptions;
use crate::voice::RPC_ERR_VOICE_FAILED;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::Arc;

pub const JSONRPC_PARSE_ERROR: i32 = -32700;
pub const JSONRPC_INVALID_REQUEST: i32 = -32600;
pub const JSONRPC_METHOD_NOT_FOUND: i32 = -32601;
pub const JSONRPC_INVALID_PARAMS: i32 = -32602;
pub const JSONRPC_INTERNAL_ERROR: i32 = -32603;

/// Immutable host runtime configuration supplied via CLI arguments.
#[derive(Debug, Clone)]
pub struct HostConfig {
    pub pipe_name: String,
    pub vault_namespace: String,
    pub allow_test_hooks: bool,
}

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    jsonrpc: String,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Option<Value>,
}

#[derive(Debug, Serialize)]
struct JsonRpcErrorObj {
    code: i32,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcErrorObj>,
}

impl JsonRpcResponse {
    fn ok(id: Value, result: Value) -> String {
        serde_json::to_string(&Self {
            jsonrpc: "2.0",
            id,
            result: Some(result),
            error: None,
        })
        .expect("JSON-RPC ok response serialization cannot fail")
    }

    fn err(id: Value, code: i32, message: impl Into<String>, data: Option<Value>) -> String {
        serde_json::to_string(&Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(JsonRpcErrorObj {
                code,
                message: message.into(),
                data,
            }),
        })
        .expect("JSON-RPC error response serialization cannot fail")
    }
}

/// Optional session-state hook so unit tests can exercise locked-PC enforcement cleanly
/// without actually locking the developer workstation.
pub type SessionCheckFn = Arc<dyn Fn() -> DesktopSessionState + Send + Sync>;

pub struct RpcDispatcher {
    config: HostConfig,
    uia: UiaWorkerHandle,
    redaction: Arc<RedactionRegistry>,
    session_check: SessionCheckFn,
    voice: Arc<VoiceManager>,
}

impl RpcDispatcher {
    pub fn new(
        config: HostConfig,
        uia: UiaWorkerHandle,
        redaction: Arc<RedactionRegistry>,
    ) -> Self {
        Self::with_session_checker(config, uia, redaction, Arc::new(check_session_state))
    }

    pub fn with_session_checker(
        config: HostConfig,
        uia: UiaWorkerHandle,
        redaction: Arc<RedactionRegistry>,
        session_check: SessionCheckFn,
    ) -> Self {
        Self {
            config,
            uia,
            redaction,
            session_check,
            voice: Arc::new(VoiceManager::new()),
        }
    }

    pub fn shutdown_uia(&mut self) {
        self.voice.shutdown();
        self.uia.shutdown();
    }

    /// Parses and dispatches a single newline-delimited JSON-RPC 2.0 request line.
    pub fn dispatch_line(&mut self, line: &str) -> DispatchOutcome {
        let req: JsonRpcRequest = match serde_json::from_str(line) {
            Ok(r) => r,
            Err(e) => {
                return DispatchOutcome::Respond(JsonRpcResponse::err(
                    Value::Null,
                    JSONRPC_PARSE_ERROR,
                    format!("Parse error: {e}"),
                    None,
                ));
            }
        };

        let is_notification = req.id.is_none();
        let id = req.id.clone().unwrap_or(Value::Null);

        if req.jsonrpc != "2.0" || req.method.trim().is_empty() {
            return DispatchOutcome::Respond(JsonRpcResponse::err(
                id,
                JSONRPC_INVALID_REQUEST,
                "Invalid Request: 'jsonrpc' must be '2.0' and 'method' must be non-empty",
                None,
            ));
        }

        if let Some(ref p) = req.params {
            if !p.is_object() && !p.is_null() {
                return DispatchOutcome::Respond(JsonRpcResponse::err(
                    id,
                    JSONRPC_INVALID_PARAMS,
                    "Invalid params: expected JSON object or null",
                    None,
                ));
            }
        }

        let params = req
            .params
            .and_then(|v| if v.is_null() { None } else { Some(v) })
            .unwrap_or_else(|| json!({}));

        match req.method.as_str() {
            "host.ping" => {
                let res = json!({
                    "ok": true,
                    "pid": std::process::id(),
                    "pipe": self.config.pipe_name,
                    "uiaThreadMta": self.uia.is_mta_initialized(),
                    "version": env!("CARGO_PKG_VERSION"),
                });
                self.finish_ok(id, is_notification, res)
            }

            "host.shutdown" => {
                let res = json!({
                    "ok": true,
                    "shuttingDown": true,
                });
                if is_notification {
                    DispatchOutcome::Shutdown
                } else {
                    DispatchOutcome::RespondAndShutdown(JsonRpcResponse::ok(id, res))
                }
            }

            "desktop.session_state" => {
                let state = (self.session_check)();
                self.finish_ok(
                    id,
                    is_notification,
                    serde_json::to_value(state).unwrap_or_else(|_| json!({ "unlocked": false })),
                )
            }

            "vault.register_redaction_key" => {
                let outcome = self.handle_register_redaction_key(&params);
                self.finish_result(id, is_notification, outcome)
            }

            "debug.crash" => {
                if !self.config.allow_test_hooks {
                    return self.finish_err(
                        id,
                        is_notification,
                        JSONRPC_METHOD_NOT_FOUND,
                        "Method not found: debug.crash",
                        None,
                    );
                }
                let _ = writeln!(
                    std::io::stderr(),
                    "karta-native-host: debug.crash triggered (--allow-test-hooks); terminating with exit code 139"
                );
                let _ = std::io::stderr().flush();
                // Authentic abrupt crash with no RPC response so watchdog recovery is proven live.
                std::process::exit(139);
            }

            // Desktop UIA / input / capture actions: ALWAYS check locked-PC state first (§1.1)!
            "uia.list_windows"
            | "uia.focus_window"
            | "uia.observe"
            | "uia.click"
            | "uia.type"
            | "uia.select"
            | "uia.key"
            | "uia.read_text"
            | "capture.screenshot" => {
                let session = (self.session_check)();
                if !session.unlocked {
                    return self.finish_err(
                        id,
                        is_notification,
                        RPC_ERR_PC_LOCKED,
                        LOCKED_PC_MESSAGE_HINGLISH,
                        Some(json!({
                            "unlocked": false,
                            "sessionId": session.session_id,
                            "reason": session.reason,
                        })),
                    );
                }

                let outcome = match req.method.as_str() {
                    "uia.list_windows" => self.handle_list_windows(&params),
                    "uia.focus_window" => self.handle_focus_window(&params),
                    "uia.observe" => self.handle_observe(&params),
                    "uia.click" => self.handle_click(&params),
                    "uia.type" => self.handle_type(&params),
                    "uia.select" => self.handle_select(&params),
                    "uia.key" => self.handle_key(&params),
                    "uia.read_text" => self.handle_read_text(&params),
                    "capture.screenshot" => self.handle_capture_screenshot(&params),
                    _ => unreachable!(),
                };

                self.finish_result(id, is_notification, outcome)
            }

            // Voice pipeline RPCs (§2.5, §3, §5.4)
            "voice.list_devices" => {
                let res = self.handle_voice_list_devices(&params);
                self.finish_result(id, is_notification, res)
            }
            "voice.status" => {
                let res = self.handle_voice_status(&params);
                self.finish_result(id, is_notification, res)
            }
            "voice.configure" => {
                let res = self.handle_voice_configure(&params);
                self.finish_result(id, is_notification, res)
            }
            "voice.playback_status" => {
                let res = self.handle_voice_playback_status(&params);
                self.finish_result(id, is_notification, res)
            }
            "voice.capture_mic" => {
                let res = self.handle_voice_capture_mic(&params);
                self.finish_result(id, is_notification, res)
            }
            "voice.vad" => {
                let res = self.handle_voice_vad(&params);
                self.finish_result(id, is_notification, res)
            }
            "voice.transcribe" => {
                let res = self.handle_voice_transcribe(&params);
                self.finish_result(id, is_notification, res)
            }
            "voice.speak" => {
                let res = self.handle_voice_speak(&params);
                self.finish_result(id, is_notification, res)
            }
            "voice.unload" => {
                let res = self.handle_voice_unload(&params);
                self.finish_result(id, is_notification, res)
            }

            // Local Windows.Media.Ocr RPCs (§3, §5.1, §5.2)
            "ocr.check_language_pack" => {
                let res = self.handle_ocr_check_language_pack();
                self.finish_result(id, is_notification, res)
            }
            "ocr.recognize" => {
                let res = self.handle_ocr_recognize(&params);
                self.finish_result(id, is_notification, res)
            }

            other => self.finish_err(
                id,
                is_notification,
                JSONRPC_METHOD_NOT_FOUND,
                format!("Method not found: {other}"),
                None,
            ),
        }
    }

    fn finish_result(
        &self,
        id: Value,
        is_notification: bool,
        outcome: Result<Value, (i32, String, Option<Value>)>,
    ) -> DispatchOutcome {
        match outcome {
            Ok(val) => self.finish_ok(id, is_notification, val),
            Err((code, msg, data)) => self.finish_err(id, is_notification, code, msg, data),
        }
    }

    fn finish_ok(&self, id: Value, is_notification: bool, result: Value) -> DispatchOutcome {
        if is_notification {
            DispatchOutcome::NoResponse
        } else {
            DispatchOutcome::Respond(JsonRpcResponse::ok(id, result))
        }
    }

    fn finish_err(
        &self,
        id: Value,
        is_notification: bool,
        code: i32,
        message: impl Into<String>,
        data: Option<Value>,
    ) -> DispatchOutcome {
        if is_notification {
            DispatchOutcome::NoResponse
        } else {
            DispatchOutcome::Respond(JsonRpcResponse::err(id, code, message, data))
        }
    }

    fn handle_register_redaction_key(
        &self,
        params: &Value,
    ) -> Result<Value, (i32, String, Option<Value>)> {
        let key = params
            .get("key")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                (
                    JSONRPC_INVALID_PARAMS,
                    "vault.register_redaction_key requires non-empty string param 'key'".to_string(),
                    None,
                )
            })?;

        let namespace = params
            .get("namespace")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.config.vault_namespace);

        let secret_opt =
            karta_native_addon::vault::read_secret_for_redaction(Some(namespace), key).map_err(
                |e| {
                    (
                        RPC_ERR_VAULT_BINDING_REFUSED,
                        format!("Failed to load vault key '{key}' for redaction: {e}"),
                        Some(json!({ "key": key })),
                    )
                },
            )?;

        let secret = secret_opt.ok_or_else(|| {
            (
                RPC_ERR_VAULT_BINDING_REFUSED,
                format!("Vault key '{key}' not found in namespace '{namespace}'"),
                Some(json!({ "key": key })),
            )
        })?;

        self.redaction.register_secret(key.to_string(), secret);

        Ok(json!({
            "ok": true,
            "key": key,
            "activeRedactionKeyCount": self.redaction.active_secret_count(),
            "activeRedactionKeys": self.redaction.active_secret_keys(),
        }))
    }

    fn handle_list_windows(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let include_untitled = params
            .get("includeUntitled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let windows = self
            .uia
            .list_windows(include_untitled)
            .map_err(uia_err_to_rpc)?;
        Ok(json!({ "windows": windows }))
    }

    fn handle_focus_window(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let selector = parse_window_selector(params);
        if selector.is_empty() {
            return Err((
                JSONRPC_INVALID_PARAMS,
                "uia.focus_window requires at least one of hwnd, pid, processName, titleContains, or app"
                    .to_string(),
                None,
            ));
        }
        let res = self.uia.focus_window(selector).map_err(uia_err_to_rpc)?;
        to_rpc_value(res)
    }

    fn handle_observe(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let window = parse_window_selector(params);
        let max_elements = params
            .get("maxElements")
            .and_then(Value::as_u64)
            .map(|n| n as usize)
            .unwrap_or(DEFAULT_MAX_ELEMENTS);
        let max_depth = params
            .get("maxDepth")
            .and_then(Value::as_u64)
            .map(|n| n as usize)
            .unwrap_or(DEFAULT_MAX_DEPTH);
        let include_screenshot = params
            .get("includeScreenshot")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let obs = self
            .uia
            .observe(ObserveParams {
                window,
                max_elements,
                max_depth,
                include_screenshot,
            })
            .map_err(uia_err_to_rpc)?;
        to_rpc_value(obs)
    }

    fn handle_click(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let selector = parse_element_selector(params);
        if !selector.has_element_criteria() {
            return Err((
                JSONRPC_INVALID_PARAMS,
                "uia.click requires at least one of ref, target, automationId, name, or controlType"
                    .to_string(),
                None,
            ));
        }
        let res = self.uia.click(selector).map_err(uia_err_to_rpc)?;
        to_rpc_value(res)
    }

    fn handle_type(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let selector = parse_element_selector(params);
        if !selector.has_element_criteria() {
            return Err((
                JSONRPC_INVALID_PARAMS,
                "uia.type requires at least one of ref, target, automationId, name, or controlType"
                    .to_string(),
                None,
            ));
        }
        let text = params
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                (
                    JSONRPC_INVALID_PARAMS,
                    "uia.type requires string param 'text'".to_string(),
                    None,
                )
            })?
            .to_string();

        let allow_visible_field = params
            .get("allowVisibleField")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let clear_first = params
            .get("clearFirst")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let vault_namespace = params
            .get("vaultNamespace")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let res = self
            .uia
            .type_text(TypeParams {
                selector,
                text,
                allow_visible_field,
                clear_first,
                vault_namespace,
            })
            .map_err(uia_err_to_rpc)?;
        to_rpc_value(res)
    }

    fn handle_select(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let selector = parse_element_selector(params);
        if !selector.has_element_criteria() {
            return Err((
                JSONRPC_INVALID_PARAMS,
                "uia.select requires at least one of ref, target, automationId, name, or controlType"
                    .to_string(),
                None,
            ));
        }
        let value = params
            .get("value")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                (
                    JSONRPC_INVALID_PARAMS,
                    "uia.select requires string param 'value'".to_string(),
                    None,
                )
            })?
            .to_string();

        let res = self
            .uia
            .select(SelectParams { selector, value })
            .map_err(uia_err_to_rpc)?;
        to_rpc_value(res)
    }

    fn handle_key(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let combo = params
            .get("combo")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                (
                    JSONRPC_INVALID_PARAMS,
                    "uia.key requires non-empty string param 'combo'".to_string(),
                    None,
                )
            })?
            .to_string();

        let window = parse_window_selector(params);
        let res = self
            .uia
            .key(KeyParams { combo, window })
            .map_err(uia_err_to_rpc)?;
        to_rpc_value(res)
    }

    fn handle_read_text(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let selector = parse_element_selector(params);
        let res = self.uia.read_text(selector).map_err(uia_err_to_rpc)?;
        to_rpc_value(res)
    }

    fn handle_capture_screenshot(
        &self,
        params: &Value,
    ) -> Result<Value, (i32, String, Option<Value>)> {
        let desktop = params
            .get("desktop")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let win_sel = parse_window_selector(params);
        let hwnd = if desktop {
            None
        } else if let Some(h) = win_sel.hwnd {
            Some(h)
        } else if !win_sel.is_empty() {
            let info = self.uia.resolve_window(win_sel).map_err(uia_err_to_rpc)?;
            Some(info.hwnd)
        } else {
            None
        };

        let extra_redact_boxes: Vec<RedactionBoxInput> = match params.get("redactBboxes") {
            Some(val) if !val.is_null() => serde_json::from_value(val.clone()).map_err(|e| {
                (
                    JSONRPC_INVALID_PARAMS,
                    format!("Invalid 'redactBboxes' param: {e}"),
                    None,
                )
            })?,
            _ => Vec::new(),
        };

        let coordinate_space_screen = params
            .get("coordinateSpace")
            .and_then(Value::as_str)
            .map(|s| s.eq_ignore_ascii_case("screen"))
            .unwrap_or(false);

        let output_path = params
            .get("outputPath")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let include_base64 = params
            .get("includeBase64")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let req = CaptureRequest {
            hwnd,
            desktop,
            extra_redact_boxes,
            coordinate_space_screen,
            output_path,
            include_base64,
        };

        let shot = capture_screenshot(&req, &self.redaction)
            .map_err(|e| (RPC_ERR_UIA_ACTION_FAILED, e, None))?;
        to_rpc_value(shot)
    }

    fn handle_voice_list_devices(
        &self,
        params: &Value,
    ) -> Result<Value, (i32, String, Option<Value>)> {
        let direction = params
            .get("direction")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let res = voice_list_devices(direction)
            .map_err(|e| (RPC_ERR_VOICE_FAILED, e, None))?;
        to_rpc_value(res)
    }

    fn handle_voice_status(
        &self,
        params: &Value,
    ) -> Result<Value, (i32, String, Option<Value>)> {
        let extra_pids = parse_u32_array(params.get("monitoredPids"));
        let status = self.voice.status(extra_pids.as_deref());
        to_rpc_value(status)
    }

    fn handle_voice_configure(
        &self,
        params: &Value,
    ) -> Result<Value, (i32, String, Option<Value>)> {
        let idle_timeout_ms = params.get("idleTimeoutMs").and_then(Value::as_u64);
        let asr_backend = match params
            .get("defaultAsrBackend")
            .or_else(|| params.get("asrBackend"))
            .and_then(Value::as_str)
        {
            Some(raw) => Some(AsrBackend::parse(raw).ok_or_else(|| {
                (
                    JSONRPC_INVALID_PARAMS,
                    format!("Unsupported ASR backend '{raw}'"),
                    None,
                )
            })?),
            None => None,
        };
        let models_dir = params
            .get("modelsDir")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let monitored_pids = parse_u32_array(params.get("monitoredPids"));
        let threads = params
            .get("threads")
            .and_then(Value::as_u64)
            .map(|n| n as usize);

        let status = self.voice.configure(VoiceConfigureParams {
            idle_timeout_ms,
            asr_backend,
            models_dir,
            monitored_pids,
            threads,
        });
        to_rpc_value(status)
    }

    fn handle_voice_playback_status(
        &self,
        params: &Value,
    ) -> Result<Value, (i32, String, Option<Value>)> {
        let extra_pids = parse_u32_array(params.get("monitoredPids"));
        let names: Option<Vec<String>> = params
            .get("monitoredProcessNames")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            });
        let peak_threshold = params
            .get("peakThreshold")
            .and_then(Value::as_f64)
            .map(|v| v as f32);

        let status = self.voice.playback_status(
            extra_pids.as_deref(),
            names.as_deref(),
            peak_threshold,
        );
        to_rpc_value(status)
    }

    fn handle_voice_capture_mic(
        &self,
        params: &Value,
    ) -> Result<Value, (i32, String, Option<Value>)> {
        let max_duration_ms = params
            .get("maxDurationMs")
            .and_then(Value::as_u64)
            .unwrap_or(5_000);
        let target_sample_rate = params
            .get("sampleRate")
            .or_else(|| params.get("targetSampleRate"))
            .and_then(Value::as_u64)
            .map(|n| n as u32)
            .unwrap_or(DEFAULT_TARGET_SAMPLE_RATE);
        let device_id = params
            .get("deviceId")
            .and_then(Value::as_str)
            .map(|s| s.to_string());
        let device_name = params
            .get("deviceName")
            .and_then(Value::as_str)
            .map(|s| s.to_string());

        let res = capture_mic(&CaptureMicRequest {
            max_duration_ms,
            device_id,
            device_name,
            target_sample_rate,
        })
        .map_err(|e| (RPC_ERR_VOICE_FAILED, e, None))?;
        to_rpc_value(res)
    }

    fn handle_voice_vad(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let audio = parse_audio_input(params)?;
        let mut opts = VadOptions::default();
        if let Some(t) = params.get("threshold").and_then(Value::as_f64) {
            opts.threshold = t as f32;
        }
        if let Some(ms) = params.get("minSpeechMs").and_then(Value::as_f64) {
            opts.min_speech_ms = ms.max(0.0);
        }
        if let Some(ms) = params.get("minSilenceMs").and_then(Value::as_f64) {
            opts.min_silence_ms = ms.max(0.0);
        }
        if let Some(ms) = params.get("padMs").and_then(Value::as_f64) {
            opts.pad_ms = ms.max(0.0);
        }
        if let Some(trim) = params
            .get("trimSilence")
            .or_else(|| params.get("returnTrimmedWav"))
            .and_then(Value::as_bool)
        {
            opts.return_trimmed_wav = trim;
        }

        let res = self
            .voice
            .detect_speech(&audio, &opts)
            .map_err(|e| (RPC_ERR_VOICE_FAILED, e, None))?;
        to_rpc_value(res)
    }

    fn handle_voice_transcribe(
        &self,
        params: &Value,
    ) -> Result<Value, (i32, String, Option<Value>)> {
        let audio = parse_audio_input(params)?;
        let backend = match params.get("backend").and_then(Value::as_str) {
            Some(raw) => Some(AsrBackend::parse(raw).ok_or_else(|| {
                (
                    JSONRPC_INVALID_PARAMS,
                    format!("Unsupported ASR backend '{raw}'"),
                    None,
                )
            })?),
            None => None,
        };
        let language = params
            .get("language")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let run_vad = params
            .get("runVad")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let threads = params
            .get("threads")
            .and_then(Value::as_u64)
            .map(|n| n as usize);

        let res = self
            .voice
            .transcribe(&audio, backend, language, run_vad, threads)
            .map_err(|e| (RPC_ERR_VOICE_FAILED, e, None))?;
        to_rpc_value(res)
    }

    fn handle_voice_speak(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let text = params
            .get("text")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                (
                    JSONRPC_INVALID_PARAMS,
                    "voice.speak requires non-empty string param 'text'".to_string(),
                    None,
                )
            })?
            .to_string();

        let play = params
            .get("play")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let output_path = params
            .get("outputPath")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let noise_scale = params
            .get("noiseScale")
            .and_then(Value::as_f64)
            .map(|v| v as f32);
        let noise_w = params
            .get("noiseW")
            .and_then(Value::as_f64)
            .map(|v| v as f32);
        let length_scale = params
            .get("lengthScale")
            .and_then(Value::as_f64)
            .map(|v| v as f32)
            .or_else(|| {
                params
                    .get("speed")
                    .and_then(Value::as_f64)
                    .filter(|&s| s > 0.1 && s <= 5.0)
                    .map(|s| (1.0 / s) as f32)
            });

        let res = self
            .voice
            .speak(&TtsSpeakRequest {
                text,
                play,
                output_path,
                noise_scale,
                length_scale,
                noise_w,
            })
            .map_err(|e| (RPC_ERR_VOICE_FAILED, e, None))?;
        to_rpc_value(res)
    }

    fn handle_voice_unload(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let component = VoiceUnloadComponent::parse(
            params.get("component").and_then(Value::as_str),
        )
        .map_err(|e| (JSONRPC_INVALID_PARAMS, e, None))?;
        let res = self.voice.unload(component);
        to_rpc_value(res)
    }

    fn handle_ocr_check_language_pack(&self) -> Result<Value, (i32, String, Option<Value>)> {
        let status = ocr_check_language_pack();
        to_rpc_value(status)
    }

    fn handle_ocr_recognize(&self, params: &Value) -> Result<Value, (i32, String, Option<Value>)> {
        let png_base64 = params
            .get("pngBase64")
            .and_then(Value::as_str)
            .map(|s| s.to_string());
        let png_path = params
            .get("pngPath")
            .and_then(Value::as_str)
            .map(|s| s.to_string());
        let hwnd = params.get("hwnd").and_then(Value::as_i64).map(|v| v as isize);
        let desktop = params
            .get("desktop")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let language = params
            .get("language")
            .and_then(Value::as_str)
            .map(|s| s.to_string());
        let is_captcha_region = params
            .get("isCaptchaRegion")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let region_label = params
            .get("regionLabel")
            .or_else(|| params.get("elementName"))
            .and_then(Value::as_str)
            .map(|s| s.to_string());

        let region = parse_optional_region(params.get("region"));

        let req = OcrRecognizeRequest {
            png_base64,
            png_path,
            hwnd,
            desktop,
            language,
            region,
            is_captcha_region,
            region_label,
        };

        // §1.1 Locked-PC guard when OCR needs a live interactive desktop/window capture.
        if !req.is_captcha_region && req.requires_live_desktop_capture() {
            let session = (self.session_check)();
            if !session.unlocked {
                return Err((
                    RPC_ERR_PC_LOCKED,
                    LOCKED_PC_MESSAGE_HINGLISH.to_string(),
                    Some(json!({
                        "unlocked": false,
                        "sessionId": session.session_id,
                        "reason": session.reason,
                    })),
                ));
            }
        }

        let res = ocr_recognize(&req, &self.redaction)
            .map_err(|e| (RPC_ERR_OCR_FAILED, e, None))?;
        to_rpc_value(res)
    }
}

fn parse_optional_region(val: Option<&Value>) -> Option<BoundingBox> {
    let reg_val = val.filter(|v| v.is_object())?;
    let x = reg_val.get("x").and_then(Value::as_f64).unwrap_or(0.0).floor() as i32;
    let y = reg_val.get("y").and_then(Value::as_f64).unwrap_or(0.0).floor() as i32;
    let width = reg_val
        .get("width")
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        .ceil()
        .max(0.0) as u32;
    let height = reg_val
        .get("height")
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        .ceil()
        .max(0.0) as u32;
    (width > 0 && height > 0).then(|| BoundingBox::new(x, y, width, height))
}

fn parse_u32_array(val: Option<&Value>) -> Option<Vec<u32>> {
    val.and_then(Value::as_array).map(|arr| {
        arr.iter()
            .filter_map(Value::as_u64)
            .filter_map(|n| u32::try_from(n).ok())
            .collect()
    })
}

fn parse_audio_input(
    params: &Value,
) -> Result<crate::voice::capture::AudioBuffer, (i32, String, Option<Value>)> {
    let wav_path = params.get("wavPath").and_then(Value::as_str);
    let wav_base64 = params.get("wavBase64").and_then(Value::as_str);
    let pcm16_base64 = params.get("pcm16Base64").and_then(Value::as_str);
    let sample_rate = params
        .get("sampleRate")
        .and_then(Value::as_u64)
        .map(|n| n as u32);
    decode_audio_input(wav_path, wav_base64, pcm16_base64, sample_rate)
        .map_err(|e| (JSONRPC_INVALID_PARAMS, e, None))
}

fn parse_window_selector(params: &Value) -> WindowSelector {
    WindowSelector {
        hwnd: params.get("hwnd").and_then(Value::as_i64).map(|v| v as isize),
        pid: params.get("pid").and_then(Value::as_u64).map(|v| v as u32),
        process_name: params
            .get("processName")
            .and_then(Value::as_str)
            .map(|s| s.to_string()),
        title_contains: params
            .get("titleContains")
            .and_then(Value::as_str)
            .map(|s| s.to_string()),
        app: params
            .get("app")
            .and_then(Value::as_str)
            .map(|s| s.to_string()),
    }
}

fn parse_element_selector(params: &Value) -> ElementSelector {
    let mut sel = ElementSelector {
        element_ref: params
            .get("ref")
            .or_else(|| params.get("elementRef"))
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        automation_id: params
            .get("automationId")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        name: params
            .get("name")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        control_type: params
            .get("controlType")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        hwnd: params.get("hwnd").and_then(Value::as_i64).map(|v| v as isize),
        pid: params.get("pid").and_then(Value::as_u64).map(|v| v as u32),
        process_name: params
            .get("processName")
            .and_then(Value::as_str)
            .map(|s| s.to_string()),
        title_contains: params
            .get("titleContains")
            .and_then(Value::as_str)
            .map(|s| s.to_string()),
    };

    if let Some(target) = params.get("target") {
        apply_target_param(&mut sel, target);
    }

    sel
}

fn apply_target_param(sel: &mut ElementSelector, target: &Value) {
    if let Some(s) = target.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        if s.starts_with("@u") && s[2..].chars().all(|c| c.is_ascii_digit()) {
            if sel.element_ref.is_none() {
                sel.element_ref = Some(s.to_string());
            }
        } else if sel.name.is_none() {
            sel.name = Some(s.to_string());
        }
        return;
    }

    if !target.is_object() {
        return;
    }

    let nested = parse_element_selector(target);
    if sel.element_ref.is_none() {
        sel.element_ref = nested.element_ref;
    }
    if sel.automation_id.is_none() {
        sel.automation_id = nested.automation_id;
    }
    if sel.name.is_none() {
        sel.name = nested.name;
    }
    if sel.control_type.is_none() {
        sel.control_type = nested.control_type;
    }
    if sel.hwnd.is_none() {
        sel.hwnd = nested.hwnd;
    }
    if sel.pid.is_none() {
        sel.pid = nested.pid;
    }
    if sel.process_name.is_none() {
        sel.process_name = nested.process_name;
    }
    if sel.title_contains.is_none() {
        sel.title_contains = nested.title_contains;
    }
}

fn uia_err_to_rpc(err: UiaError) -> (i32, String, Option<Value>) {
    (err.code, err.message, err.data)
}

fn to_rpc_value<T: Serialize>(v: T) -> Result<Value, (i32, String, Option<Value>)> {
    serde_json::to_value(v).map_err(|e| {
        (
            JSONRPC_INTERNAL_ERROR,
            format!("Response serialization error: {e}"),
            None,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_dispatcher(allow_test_hooks: bool, locked: bool) -> RpcDispatcher {
        let redaction = Arc::new(RedactionRegistry::new());
        let uia = UiaWorkerHandle::spawn("karta-test/vault/".to_string(), Arc::clone(&redaction))
            .expect("spawn MTA UIA worker");
        let cfg = HostConfig {
            pipe_name: r"\\.\pipe\karta-host-test-dispatcher".to_string(),
            vault_namespace: "karta-test/vault/".to_string(),
            allow_test_hooks,
        };
        let checker: SessionCheckFn = if locked {
            Arc::new(|| DesktopSessionState::locked(1, true, "unit_test_locked"))
        } else {
            Arc::new(|| DesktopSessionState::unlocked(1))
        };
        RpcDispatcher::with_session_checker(cfg, uia, redaction, checker)
    }

    #[test]
    fn ping_reports_mta_and_shutdown_exits_cleanly() {
        let mut disp = make_dispatcher(false, false);

        let ping_out = disp.dispatch_line(r#"{"jsonrpc":"2.0","id":1,"method":"host.ping"}"#);
        let DispatchOutcome::Respond(body) = ping_out else {
            panic!("expected Respond");
        };
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["result"]["ok"], true);
        assert_eq!(v["result"]["uiaThreadMta"], true);
        assert_eq!(v["result"]["pid"], std::process::id());

        let shut_out = disp.dispatch_line(r#"{"jsonrpc":"2.0","id":2,"method":"host.shutdown"}"#);
        assert!(matches!(shut_out, DispatchOutcome::RespondAndShutdown(_)));
    }

    #[test]
    fn debug_crash_rejected_without_allow_test_hooks() {
        let mut disp = make_dispatcher(false, false);
        let out = disp.dispatch_line(r#"{"jsonrpc":"2.0","id":9,"method":"debug.crash"}"#);
        let DispatchOutcome::Respond(body) = out else {
            panic!("expected Respond");
        };
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["error"]["code"], JSONRPC_METHOD_NOT_FOUND);
    }

    #[test]
    fn locked_pc_refuses_all_desktop_actions_with_exact_hinglish() {
        let mut disp = make_dispatcher(false, true);

        let methods = [
            r#"{"jsonrpc":"2.0","id":1,"method":"uia.list_windows"}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"uia.focus_window","params":{"titleContains":"Notes"}}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"uia.observe"}"#,
            r#"{"jsonrpc":"2.0","id":4,"method":"uia.click","params":{"ref":"@u1"}}"#,
            r#"{"jsonrpc":"2.0","id":5,"method":"uia.type","params":{"ref":"@u1","text":"hi"}}"#,
            r#"{"jsonrpc":"2.0","id":6,"method":"uia.select","params":{"ref":"@u1","value":"A"}}"#,
            r#"{"jsonrpc":"2.0","id":7,"method":"uia.key","params":{"combo":"Enter"}}"#,
            r#"{"jsonrpc":"2.0","id":8,"method":"uia.read_text"}"#,
            r#"{"jsonrpc":"2.0","id":9,"method":"capture.screenshot"}"#,
        ];

        for req in methods {
            let out = disp.dispatch_line(req);
            let DispatchOutcome::Respond(body) = out else {
                panic!("expected Respond for {req}");
            };
            let v: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(v["error"]["code"], RPC_ERR_PC_LOCKED, "req={req}");
            assert_eq!(
                v["error"]["message"], LOCKED_PC_MESSAGE_HINGLISH,
                "req={req}"
            );
        }

        // desktop.session_state itself MUST still succeed and report unlocked: false.
        let out =
            disp.dispatch_line(r#"{"jsonrpc":"2.0","id":10,"method":"desktop.session_state"}"#);
        let DispatchOutcome::Respond(body) = out else {
            panic!("expected Respond");
        };
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["result"]["unlocked"], false);
        assert_eq!(v["result"]["messageHinglish"], LOCKED_PC_MESSAGE_HINGLISH);
    }

    #[test]
    fn parses_flat_and_nested_element_selectors() {
        let flat = parse_element_selector(&json!({ "ref": "@u3", "hwnd": 42 }));
        assert_eq!(flat.element_ref.as_deref(), Some("@u3"));
        assert_eq!(flat.hwnd, Some(42));

        let target_ref = parse_element_selector(&json!({ "target": "@u7", "hwnd": 99 }));
        assert_eq!(target_ref.element_ref.as_deref(), Some("@u7"));
        assert_eq!(target_ref.hwnd, Some(99));

        let target_name = parse_element_selector(&json!({ "target": "Save Draft" }));
        assert_eq!(target_name.name.as_deref(), Some("Save Draft"));
        assert!(target_name.element_ref.is_none());

        let target_obj = parse_element_selector(&json!({
            "target": { "automationId": "btnSave", "controlType": "Button" },
            "hwnd": 12
        }));
        assert_eq!(target_obj.automation_id.as_deref(), Some("btnSave"));
        assert_eq!(target_obj.control_type.as_deref(), Some("Button"));
        assert_eq!(target_obj.hwnd, Some(12));
    }

    #[cfg(windows)]
    #[test]
    fn register_redaction_key_loads_from_rust_vault_without_ipc_secret() {
        struct NsCleanup(String);
        impl Drop for NsCleanup {
            fn drop(&mut self) {
                let _ = karta_native_addon::vault::purge_namespace(&self.0);
            }
        }

        let ns = format!("karta-host-ut-{}/vault/", uuid::Uuid::new_v4());
        let _cleanup = NsCleanup(ns.clone());
        let canary = "HostRedactionCanary#4421";

        karta_native_addon::vault::set_secret(
            Some(&ns),
            "host_canary",
            canary,
            &["app:powershell.exe".to_string()],
        )
        .expect("store test secret in isolated namespace");

        let redaction = Arc::new(RedactionRegistry::new());
        let uia = UiaWorkerHandle::spawn(ns.clone(), Arc::clone(&redaction))
            .expect("spawn MTA UIA worker");
        let cfg = HostConfig {
            pipe_name: r"\\.\pipe\karta-host-ut-redaction".to_string(),
            vault_namespace: ns.clone(),
            allow_test_hooks: false,
        };
        let mut disp = RpcDispatcher::with_session_checker(
            cfg,
            uia,
            Arc::clone(&redaction),
            Arc::new(|| DesktopSessionState::unlocked(1)),
        );

        let out = disp.dispatch_line(
            r#"{"jsonrpc":"2.0","id":7,"method":"vault.register_redaction_key","params":{"key":"host_canary"}}"#,
        );
        let DispatchOutcome::Respond(body) = out else {
            panic!("expected Respond");
        };
        // Raw secret MUST NEVER appear in the RPC response!
        assert!(!body.contains(canary));
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["result"]["ok"], true);
        assert_eq!(v["result"]["activeRedactionKeyCount"], 1);

        let (scrubbed, count) = redaction.redact_text(&format!("echo: {canary}"));
        assert_eq!(count, 1);
        assert_eq!(scrubbed, "echo: [vault:host_canary]");
        assert!(!scrubbed.contains(canary));
    }

    #[test]
    fn voice_and_ocr_rpc_methods_dispatch_cleanly() {
        let mut disp = make_dispatcher(false, false);

        let out = disp.dispatch_line(r#"{"jsonrpc":"2.0","id":101,"method":"voice.list_devices"}"#);
        let DispatchOutcome::Respond(body) = out else {
            panic!("expected Respond");
        };
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["result"]["devices"].is_array());

        let out = disp.dispatch_line(
            r#"{"jsonrpc":"2.0","id":102,"method":"voice.configure","params":{"idleTimeoutMs":45000,"defaultAsrBackend":"whisper-hinglish-swift"}}"#,
        );
        let DispatchOutcome::Respond(body) = out else {
            panic!("expected Respond");
        };
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["result"]["idleTimeoutMs"], 45000);
        assert_eq!(v["result"]["vadLoaded"], false);
        assert_eq!(v["result"]["asrLoaded"], false);
        assert_eq!(v["result"]["ttsLoaded"], false);

        let out = disp.dispatch_line(r#"{"jsonrpc":"2.0","id":103,"method":"voice.playback_status"}"#);
        let DispatchOutcome::Respond(body) = out else {
            panic!("expected Respond");
        };
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["result"]["kartaAudioPlaying"].is_boolean());
        assert!(v["result"]["activeAudioSessions"].is_array());

        let out = disp.dispatch_line(
            r#"{"jsonrpc":"2.0","id":104,"method":"voice.unload","params":{"component":"all"}}"#,
        );
        let DispatchOutcome::Respond(body) = out else {
            panic!("expected Respond");
        };
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["result"]["beforeRssMb"].as_f64().unwrap() >= 0.0);
        assert!(v["result"]["unloaded"].is_array());

        let out = disp.dispatch_line(r#"{"jsonrpc":"2.0","id":105,"method":"ocr.check_language_pack"}"#);
        let DispatchOutcome::Respond(body) = out else {
            panic!("expected Respond");
        };
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["result"]["requiredCapability"], "Language.Basic~~~hi-IN");
        assert!(v["result"]["hindiInstalled"].is_boolean());

        // ocr.recognize CAPTCHA refusal (§5.1)
        let out = disp.dispatch_line(
            r#"{"jsonrpc":"2.0","id":106,"method":"ocr.recognize","params":{"isCaptchaRegion":true}}"#,
        );
        let DispatchOutcome::Respond(body) = out else {
            panic!("expected Respond");
        };
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["result"]["captchaRefused"], true);
        assert_eq!(v["result"]["text"], "");

        disp.shutdown_uia();
    }

    #[test]
    fn ocr_recognize_live_desktop_respects_locked_pc_guard() {
        let mut disp = make_dispatcher(false, true);
        // No pngBase64/pngPath -> requires live desktop capture -> MUST refuse with -32010!
        let out = disp.dispatch_line(
            r#"{"jsonrpc":"2.0","id":201,"method":"ocr.recognize","params":{"desktop":true}}"#,
        );
        let DispatchOutcome::Respond(body) = out else {
            panic!("expected Respond");
        };
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["error"]["code"], RPC_ERR_PC_LOCKED);
        assert_eq!(v["error"]["message"], LOCKED_PC_MESSAGE_HINGLISH);
        disp.shutdown_uia();
    }
}
