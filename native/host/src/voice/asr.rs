//! On-demand Hinglish & Hindi ASR backends (§2.4, §2.5, §3):
//!
//! 1. `whisper-hinglish-swift` (default Lite winner, Apache-2.0):
//!    Runs `whisper-server.exe` (`whisper.cpp`) with `ggml-hinglish-swift-q5_1.bin` (~57 MB)
//!    on a free loopback port (`127.0.0.1`) strictly inside a Win32 `JobObject`
//!    (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) with stdout/stderr redirected to NUL and
//!    `CREATE_NO_WINDOW`. Peak ASR RSS is ~168 MB (fits comfortably inside the 2.5 GB
//!    Lite RAM budget alongside resident `LFM3-1.7B`), and unloading terminates the
//!    JobObject immediately to reclaim 100% of ASR RAM with zero orphans.
//!
//! 2. `indicconformer-hi-onnx` (optional pure-Rust `ort` pure-Hindi CTC backend, MIT):
//!    Loads `model.int8.onnx` + `vocab.txt` lazily into ONNX Runtime (`ort`), computes
//!    exact 80-bin Slaney NeMo log-mel spectrogram features in pure Rust, and performs
//!    greedy CTC decoding to Devanagari Hindi.

use crate::voice::capture::{encode_wav_pcm16, AudioBuffer};
use crate::voice::{get_ort_environment, VoiceModelPaths};
use karta_native_addon::sandbox::JobObject;
use ndarray::{Array1, Array3};
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::f64::consts::PI;
use std::io::{Read as _, Write as _};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt as _;

#[cfg(windows)]
const CREATE_NO_WINDOW_FLAG: u32 = 0x0800_0000;

/// Matches `AsrBackendSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum AsrBackend {
    #[serde(rename = "whisper-hinglish-swift")]
    WhisperHinglishSwift,
    #[serde(rename = "gemma-4-e2b-audio")]
    Gemma4E2bAudio,
    #[serde(rename = "indicconformer-hi-onnx")]
    IndicConformerHiOnnx,
}

impl AsrBackend {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "whisper-hinglish-swift" | "whisper" | "swift" => Some(Self::WhisperHinglishSwift),
            "indicconformer-hi-onnx" | "indicconformer" | "conformer" => {
                Some(Self::IndicConformerHiOnnx)
            }
            "gemma-4-e2b-audio" | "gemma4" => Some(Self::Gemma4E2bAudio),
            _ => None,
        }
    }
}

/// Matches `AsrSegmentSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AsrSegment {
    pub start_ms: f64,
    pub end_ms: f64,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
}

/// Matches `AsrTranscriptionResultSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AsrTranscriptionResult {
    pub text: String,
    pub backend: AsrBackend,
    pub language: String,
    pub duration_ms: f64,
    pub audio_duration_ms: f64,
    pub rtf: f64,
    pub confidence: f64,
    pub segments: Vec<AsrSegment>,
    pub fallback_used: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_rss_mb: Option<f64>,
}

/// Live Job-Object-confined `whisper-server.exe` process handle.
struct WhisperServerHandle {
    child: Child,
    job: JobObject,
    port: u16,
    pid: u32,
}

impl WhisperServerHandle {
    fn spawn(
        server_exe: &Path,
        model_path: &Path,
        threads: usize,
        language: &str,
    ) -> Result<Self, String> {
        if !server_exe.is_file() {
            return Err(format!(
                "whisper-server.exe not found at '{}'",
                server_exe.display()
            ));
        }
        if !model_path.is_file() {
            return Err(format!(
                "whisper-hinglish-swift GGML model not found at '{}'",
                model_path.display()
            ));
        }

        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to pick free loopback port for whisper-server: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to read bound port: {e}"))?
            .port();
        drop(listener);

        let job = JobObject::new()
            .map_err(|e| format!("Failed to create KILL_ON_JOB_CLOSE JobObject for ASR: {e}"))?;

        let mut cmd = Command::new(server_exe);
        cmd.arg("-m")
            .arg(model_path)
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg(port.to_string())
            .arg("-t")
            .arg(threads.clamp(1, 16).to_string())
            .arg("-l")
            .arg(if language.is_empty() { "hi" } else { language })
            .arg("-bs")
            .arg("1")
            .arg("-bo")
            .arg("1")
            .arg("-ng")
            .arg("-sns")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        if let Some(exe_dir) = server_exe.parent() {
            cmd.current_dir(exe_dir);
        }

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW_FLAG);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn whisper-server.exe: {e}"))?;
        let pid = child.id();

        if let Err(err) = job.assign_pid(pid) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "Failed to assign whisper-server.exe (pid={pid}) to JobObject: {err}"
            ));
        }

        // Poll loopback `/health` until whisper-server finishes loading the 57 MB GGML weights.
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut ready = false;
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!(
                    "whisper-server.exe exited prematurely during model load (status={status})"
                ));
            }
            if check_loopback_health(port) {
                ready = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(60));
        }

        if !ready {
            let _ = job.terminate(1);
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "whisper-server.exe did not become healthy on 127.0.0.1:{port} within 20s"
            ));
        }

        Ok(Self {
            child,
            job,
            port,
            pid,
        })
    }

    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn shutdown(&mut self) {
        let _ = self.job.terminate(0);
        self.job.close();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for WhisperServerHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Pure-Rust ONNX Runtime NeMo Conformer-CTC state for `indicconformer-hi-onnx`.
struct IndicConformerState {
    session: Session,
    id_to_tok: HashMap<usize, String>,
    blank_id: usize,
    mel_fb: Vec<f32>, // [80 * 257] row-major
}

impl IndicConformerState {
    fn load(paths: &VoiceModelPaths, threads: usize) -> Result<Self, String> {
        if !paths.indicconformer_onnx.is_file() {
            return Err(format!(
                "indicconformer-hi-onnx model not found at '{}'",
                paths.indicconformer_onnx.display()
            ));
        }
        if !paths.indicconformer_vocab.is_file() {
            return Err(format!(
                "indicconformer-hi-onnx vocab.txt not found at '{}'",
                paths.indicconformer_vocab.display()
            ));
        }

        let vocab_text = std::fs::read_to_string(&paths.indicconformer_vocab)
            .map_err(|e| format!("Failed to read vocab.txt: {e}"))?;
        let mut id_to_tok = HashMap::new();
        let mut blank_id: Option<usize> = None;
        let mut max_id = 0usize;
        for line in vocab_text.lines() {
            let line = line.trim_end_matches('\r');
            if line.is_empty() {
                continue;
            }
            let Some((tok, idx_str)) = line.rsplit_once(' ') else {
                continue;
            };
            let Ok(idx) = idx_str.parse::<usize>() else {
                continue;
            };
            max_id = max_id.max(idx);
            if tok == "<blk>" {
                blank_id = Some(idx);
            }
            id_to_tok.insert(idx, tok.to_string());
        }

        let env = get_ort_environment(paths)?;
        let session = Session::builder(env)
            .map_err(|e| format!("Failed to create IndicConformer SessionBuilder: {e}"))?
            .with_optimization_level(GraphOptimizationLevel::Level3)
            .map_err(|e| format!("Failed to set opt level: {e}"))?
            .with_intra_threads(threads.clamp(1, 8))
            .map_err(|e| format!("Failed to set intra threads: {e}"))?
            .with_inter_threads(1)
            .map_err(|e| format!("Failed to set inter threads: {e}"))?
            .commit_from_file(&paths.indicconformer_onnx)
            .map_err(|e| {
                format!(
                    "Failed to load IndicConformer ONNX '{}': {e}",
                    paths.indicconformer_onnx.display()
                )
            })?;

        let blank_id = blank_id.unwrap_or(max_id + 1);
        let mel_fb = build_slaney_mel_filterbank(16_000, 512, 80, 0.0, 8_000.0);

        Ok(Self {
            session,
            id_to_tok,
            blank_id,
            mel_fb,
        })
    }

    fn transcribe(&mut self, samples_16k: &[f32]) -> Result<(String, f64), String> {
        let (feats, n_frames) = nemo_log_mel_features(samples_16k, &self.mel_fb);
        let audio_tensor = Tensor::from_array(feats)
            .map_err(|e| format!("IndicConformer audio_signal tensor error: {e}"))?;
        let len_tensor = Tensor::from_array(Array1::from_vec(vec![n_frames as i64]))
            .map_err(|e| format!("IndicConformer length tensor error: {e}"))?;

        let outputs = self
            .session
            .run(ort::inputs![
                "audio_signal" => audio_tensor,
                "length" => len_tensor,
            ])
            .map_err(|e| format!("IndicConformer ONNX inference failed: {e}"))?;

        let (shape, data) = outputs[0]
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed to extract IndicConformer logprobs: {e}"))?;

        let dims: Vec<usize> = shape.iter().map(|&d| d.max(0) as usize).collect();
        if dims.len() != 3 || dims[2] == 0 {
            return Err(format!("Unexpected IndicConformer output shape: {dims:?}"));
        }
        let time_steps = dims[1];
        let vocab_size = dims[2];

        let mut pieces: Vec<String> = Vec::new();
        let mut prev_id: Option<usize> = None;
        let mut conf_sum = 0.0f64;
        let mut conf_count = 0usize;

        for t in 0..time_steps {
            let offset = t * vocab_size;
            let frame = &data[offset..offset + vocab_size];
            let (best_id, best_logprob) = frame
                .iter()
                .enumerate()
                .max_by(|a, b| a.1.total_cmp(b.1))
                .map(|(i, &v)| (i, v))
                .unwrap_or((self.blank_id, -10.0));

            let is_new_token = best_id != self.blank_id && Some(best_id) != prev_id;
            prev_id = Some(best_id);
            if !is_new_token {
                continue;
            }
            let Some(tok) = self.id_to_tok.get(&best_id) else {
                continue;
            };
            if tok == "<unk>" || tok == "<blk>" {
                continue;
            }
            pieces.push(tok.clone());
            conf_sum += (best_logprob as f64).exp().clamp(0.0, 1.0);
            conf_count += 1;
        }

        let joined = pieces.concat().replace('▁', " ");
        let text = joined.split_whitespace().collect::<Vec<_>>().join(" ");
        let confidence = if conf_count > 0 {
            (conf_sum / conf_count as f64).clamp(0.0, 1.0)
        } else {
            0.0
        };
        Ok((text, confidence))
    }
}

/// Manages lazily loaded ASR backends with single-active-backend discipline for Lite RAM budget.
pub struct AsrEngine {
    whisper: Option<WhisperServerHandle>,
    conformer: Option<IndicConformerState>,
    active_backend: Option<AsrBackend>,
}

impl AsrEngine {
    pub fn new() -> Self {
        Self {
            whisper: None,
            conformer: None,
            active_backend: None,
        }
    }

    pub fn is_loaded(&self) -> bool {
        self.whisper.is_some() || self.conformer.is_some()
    }

    pub fn active_backend(&self) -> Option<AsrBackend> {
        if self.is_loaded() {
            self.active_backend
        } else {
            None
        }
    }

    /// Returns child ASR server PID if `whisper-server.exe` is currently loaded.
    pub fn child_pid(&self) -> Option<u32> {
        self.whisper.as_ref().map(|h| h.pid)
    }

    /// Unloads all active ASR models/subprocesses immediately.
    pub fn unload(&mut self) -> bool {
        let mut unloaded = false;
        if let Some(mut handle) = self.whisper.take() {
            handle.shutdown();
            unloaded = true;
        }
        if self.conformer.take().is_some() {
            unloaded = true;
        }
        self.active_backend = None;
        unloaded
    }

    /// Transcribes 16 kHz mono audio using the selected local ASR backend.
    pub fn transcribe(
        &mut self,
        paths: &VoiceModelPaths,
        audio: &AudioBuffer,
        backend: AsrBackend,
        language: &str,
        threads: usize,
    ) -> Result<AsrTranscriptionResult, String> {
        let t0 = Instant::now();
        let audio_duration_ms = audio.duration_ms.max(0.0);

        if audio.samples_16k.is_empty() {
            return Ok(AsrTranscriptionResult {
                text: String::new(),
                backend,
                language: if backend == AsrBackend::IndicConformerHiOnnx {
                    "hi-Deva".to_string()
                } else {
                    "hi-Latn".to_string()
                },
                duration_ms: 0.0,
                audio_duration_ms: 0.0,
                rtf: 0.0,
                confidence: 0.0,
                segments: Vec::new(),
                fallback_used: false,
                process_rss_mb: None,
            });
        }

        match backend {
            AsrBackend::WhisperHinglishSwift => {
                self.transcribe_whisper(paths, audio, language, threads, t0, audio_duration_ms)
            }
            AsrBackend::IndicConformerHiOnnx => {
                self.transcribe_conformer(paths, audio, threads, t0, audio_duration_ms)
            }
            AsrBackend::Gemma4E2bAudio => Err(
                "gemma-4-e2b-audio runs via Standard-tier llama-server in TypeScript VoiceDriver; use 'whisper-hinglish-swift' or 'indicconformer-hi-onnx' in karta-native-host"
                    .to_string(),
            ),
        }
    }

    fn transcribe_whisper(
        &mut self,
        paths: &VoiceModelPaths,
        audio: &AudioBuffer,
        language: &str,
        threads: usize,
        t0: Instant,
        audio_duration_ms: f64,
    ) -> Result<AsrTranscriptionResult, String> {
        // Keep only one ASR backend resident at a time to protect Lite 8 GB RAM budget.
        self.conformer = None;

        let need_spawn = self.whisper.as_mut().is_none_or(|h| !h.is_alive());
        if need_spawn {
            self.whisper = None;
            let handle = WhisperServerHandle::spawn(
                &paths.whisper_server_exe,
                &paths.whisper_swift_ggml,
                threads,
                language,
            )?;
            self.whisper = Some(handle);
        }
        self.active_backend = Some(AsrBackend::WhisperHinglishSwift);

        let port = self.whisper.as_ref().expect("whisper spawned").port;
        let wav_bytes = encode_wav_pcm16(&audio.samples_16k, audio.sample_rate)?;
        let body = post_whisper_inference(port, &wav_bytes, language)?;
        let (text, segments, confidence) = parse_whisper_verbose_json(&body, audio_duration_ms)?;

        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let rtf = if audio_duration_ms > 0.0 {
            elapsed_ms / audio_duration_ms
        } else {
            0.0
        };

        Ok(AsrTranscriptionResult {
            text,
            backend: AsrBackend::WhisperHinglishSwift,
            language: "hi-Latn".to_string(),
            duration_ms: elapsed_ms,
            audio_duration_ms,
            rtf,
            confidence,
            segments,
            fallback_used: false,
            process_rss_mb: None,
        })
    }

    fn transcribe_conformer(
        &mut self,
        paths: &VoiceModelPaths,
        audio: &AudioBuffer,
        threads: usize,
        t0: Instant,
        audio_duration_ms: f64,
    ) -> Result<AsrTranscriptionResult, String> {
        if let Some(mut h) = self.whisper.take() {
            h.shutdown();
        }

        if self.conformer.is_none() {
            let state = IndicConformerState::load(paths, threads)?;
            self.conformer = Some(state);
        }
        self.active_backend = Some(AsrBackend::IndicConformerHiOnnx);

        let state = self.conformer.as_mut().expect("conformer loaded");
        let (text, confidence) = state.transcribe(&audio.samples_16k)?;
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let rtf = if audio_duration_ms > 0.0 {
            elapsed_ms / audio_duration_ms
        } else {
            0.0
        };

        let segments = if text.is_empty() {
            Vec::new()
        } else {
            vec![AsrSegment {
                start_ms: 0.0,
                end_ms: audio_duration_ms,
                text: text.clone(),
                confidence: Some(confidence),
            }]
        };

        Ok(AsrTranscriptionResult {
            text,
            backend: AsrBackend::IndicConformerHiOnnx,
            language: "hi-Deva".to_string(),
            duration_ms: elapsed_ms,
            audio_duration_ms,
            rtf,
            confidence,
            segments,
            fallback_used: false,
            process_rss_mb: None,
        })
    }
}

fn check_loopback_health(port: u16) -> bool {
    let Ok(mut stream) =
        TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(250))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let req = format!(
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp = String::new();
    if stream.read_to_string(&mut resp).is_err() {
        return false;
    }
    resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200")
}

fn post_whisper_inference(port: u16, wav_bytes: &[u8], language: &str) -> Result<String, String> {
    let boundary = "----KartaWhisperBoundary987654321";
    let lang = if language.trim().is_empty() {
        "hi"
    } else {
        language.trim()
    };

    let mut body = Vec::with_capacity(wav_bytes.len() + 1024);
    let write_field = |buf: &mut Vec<u8>, name: &str, value: &str| {
        buf.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        buf.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n")
                .as_bytes(),
        );
    };

    write_field(&mut body, "temperature", "0.0");
    write_field(&mut body, "language", lang);
    write_field(&mut body, "response_format", "verbose_json");

    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        b"Content-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n\r\n",
    );
    body.extend_from_slice(wav_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let mut stream =
        TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(5))
            .map_err(|e| format!("Failed to connect to whisper-server on 127.0.0.1:{port}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(120)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let header = format!(
        "POST /inference HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         Content-Type: multipart/form-data; boundary={boundary}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );

    stream
        .write_all(header.as_bytes())
        .and_then(|_| stream.write_all(&body))
        .and_then(|_| stream.flush())
        .map_err(|e| format!("Failed to send WAV to whisper-server: {e}"))?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("Failed to read whisper-server response: {e}"))?;

    let sep = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Malformed HTTP response from whisper-server".to_string())?;

    let head_str = String::from_utf8_lossy(&raw[..sep]);
    let status_line = head_str.lines().next().unwrap_or_default();
    if !status_line.contains(" 200 ") && !status_line.ends_with(" 200") {
        let body_preview = String::from_utf8_lossy(&raw[sep + 4..]);
        return Err(format!(
            "whisper-server returned HTTP error '{status_line}': {body_preview}"
        ));
    }

    let is_chunked = head_str
        .lines()
        .any(|l| l.to_ascii_lowercase().contains("transfer-encoding") && l.to_ascii_lowercase().contains("chunked"));

    let payload = if is_chunked {
        decode_chunked_body(&raw[sep + 4..])?
    } else {
        raw[sep + 4..].to_vec()
    };

    String::from_utf8(payload)
        .map_err(|e| format!("whisper-server returned non-UTF-8 JSON: {e}"))
}

fn decode_chunked_body(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < input.len() {
        let Some(crlf) = input[pos..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_str = std::str::from_utf8(&input[pos..pos + crlf])
            .unwrap_or("0")
            .split(';')
            .next()
            .unwrap_or("0")
            .trim();
        let size = usize::from_str_radix(size_str, 16)
            .map_err(|e| format!("Invalid chunk size '{size_str}': {e}"))?;
        pos += crlf + 2;
        if size == 0 {
            break;
        }
        if pos + size > input.len() {
            out.extend_from_slice(&input[pos..]);
            break;
        }
        out.extend_from_slice(&input[pos..pos + size]);
        pos += size + 2;
    }
    Ok(out)
}

fn parse_whisper_verbose_json(
    body: &str,
    audio_duration_ms: f64,
) -> Result<(String, Vec<AsrSegment>, f64), String> {
    let v: Value = serde_json::from_str(body)
        .map_err(|e| format!("Failed to parse whisper-server JSON: {e} (body={body})"))?;

    let text = v
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");

    let mut segments = Vec::new();
    let mut conf_sum = 0.0f64;
    let mut conf_count = 0usize;

    if let Some(arr) = v.get("segments").and_then(Value::as_array) {
        for seg in arr {
            let seg_text = seg
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let start_ms = seg.get("start").and_then(Value::as_f64).unwrap_or(0.0).max(0.0) * 1000.0;
            let end_ms = seg
                .get("end")
                .and_then(Value::as_f64)
                .map(|s| (s * 1000.0).max(start_ms))
                .unwrap_or(audio_duration_ms);

            let seg_conf = seg.get("avg_logprob").and_then(Value::as_f64).map(|lp| {
                // avg_logprob is <= 0; exp(lp) maps naturally into (0, 1].
                lp.exp().clamp(0.0, 1.0)
            });

            if let Some(c) = seg_conf {
                conf_sum += c;
                conf_count += 1;
            }

            if !seg_text.is_empty() {
                segments.push(AsrSegment {
                    start_ms,
                    end_ms,
                    text: seg_text,
                    confidence: seg_conf,
                });
            }
        }
    }

    let confidence = if conf_count > 0 {
        (conf_sum / conf_count as f64).clamp(0.0, 1.0)
    } else if !text.is_empty() {
        0.85
    } else {
        0.0
    };

    Ok((text, segments, confidence))
}

// ============================================================================
// Pure-Rust NeMo 80-bin Slaney Log-Mel Feature Extractor (matches asr_bakeoff.py)
// ============================================================================

fn hz_to_mel_slaney(hz: f64) -> f64 {
    let f_min = 0.0;
    let f_sp = 200.0 / 3.0;
    let min_log_hz = 1000.0;
    let min_log_mel = (min_log_hz - f_min) / f_sp;
    let logstep = 6.4_f64.ln() / 27.0;
    if hz >= min_log_hz {
        min_log_mel + (hz / min_log_hz).ln() / logstep
    } else {
        (hz - f_min) / f_sp
    }
}

fn mel_to_hz_slaney(mel: f64) -> f64 {
    let f_min = 0.0;
    let f_sp = 200.0 / 3.0;
    let min_log_hz = 1000.0;
    let min_log_mel = (min_log_hz - f_min) / f_sp;
    let logstep = 6.4_f64.ln() / 27.0;
    if mel >= min_log_mel {
        min_log_hz * (logstep * (mel - min_log_mel)).exp()
    } else {
        f_min + f_sp * mel
    }
}

fn build_slaney_mel_filterbank(
    sr: u32,
    n_fft: usize,
    n_mels: usize,
    fmin: f64,
    fmax: f64,
) -> Vec<f32> {
    let n_freqs = 1 + n_fft / 2;
    let fftfreqs: Vec<f64> = (0..n_freqs)
        .map(|i| (sr as f64 / 2.0) * (i as f64) / ((n_freqs - 1) as f64))
        .collect();

    let mel_min = hz_to_mel_slaney(fmin);
    let mel_max = hz_to_mel_slaney(fmax);
    let n_pts = n_mels + 2;
    let f_pts: Vec<f64> = (0..n_pts)
        .map(|i| mel_to_hz_slaney(mel_min + (mel_max - mel_min) * (i as f64) / ((n_pts - 1) as f64)))
        .collect();

    let mut weights = vec![0.0f32; n_mels * n_freqs];
    for m in 0..n_mels {
        let f_left = f_pts[m];
        let f_center = f_pts[m + 1];
        let f_right = f_pts[m + 2];
        let diff_left = (f_center - f_left).max(1e-12);
        let diff_right = (f_right - f_center).max(1e-12);
        let enorm = 2.0 / (f_right - f_left).max(1e-12);

        for (k, &freq) in fftfreqs.iter().enumerate() {
            let lower = (freq - f_left) / diff_left;
            let upper = (f_right - freq) / diff_right;
            let w = lower.min(upper).max(0.0) * enorm;
            weights[m * n_freqs + k] = w as f32;
        }
    }
    weights
}

/// In-place iterative radix-2 Cooley-Tukey FFT (`len` must be power of two, e.g. 512).
fn fft_radix2_inplace(re: &mut [f64], im: &mut [f64]) {
    let n = re.len();
    debug_assert!(n.is_power_of_two() && im.len() == n);

    // Bit-reversal permutation.
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while (j & bit) != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }

    let mut len = 2usize;
    while len <= n {
        let half = len / 2;
        let angle = -2.0 * PI / (len as f64);
        let wlen_re = angle.cos();
        let wlen_im = angle.sin();
        let mut i = 0usize;
        while i < n {
            let mut w_re = 1.0f64;
            let mut w_im = 0.0f64;
            for k in 0..half {
                let u_re = re[i + k];
                let u_im = im[i + k];
                let v_re = re[i + k + half] * w_re - im[i + k + half] * w_im;
                let v_im = re[i + k + half] * w_im + im[i + k + half] * w_re;
                re[i + k] = u_re + v_re;
                im[i + k] = u_im + v_im;
                re[i + k + half] = u_re - v_re;
                im[i + k + half] = u_im - v_im;
                let next_re = w_re * wlen_re - w_im * wlen_im;
                let next_im = w_re * wlen_im + w_im * wlen_re;
                w_re = next_re;
                w_im = next_im;
            }
            i += len;
        }
        len <<= 1;
    }
}

fn nemo_log_mel_features(audio: &[f32], mel_fb: &[f32]) -> (Array3<f32>, usize) {
    const N_FFT: usize = 512;
    const N_FREQS: usize = N_FFT / 2 + 1;
    const N_MELS: usize = 80;
    const WIN_LEN: usize = 400;
    const HOP_LEN: usize = 160;
    const PREEMPH: f32 = 0.97;

    if audio.is_empty() {
        return (Array3::<f32>::zeros((1, N_MELS, 16)), 16);
    }

    // Pre-emphasis + symmetric center zero-padding (pad = 256).
    let pad = N_FFT / 2;
    let mut x_pad = vec![0.0f32; audio.len() + 2 * pad];
    x_pad[pad] = audio[0];
    for i in 1..audio.len() {
        x_pad[pad + i] = audio[i] - PREEMPH * audio[i - 1];
    }

    if x_pad.len() < N_FFT {
        return (Array3::<f32>::zeros((1, N_MELS, 16)), 16);
    }
    let n_frames = 1 + (x_pad.len() - N_FFT) / HOP_LEN;

    // Periodic Hann window symmetrically zero-padded to 512.
    let mut win = [0.0f64; N_FFT];
    let left = (N_FFT - WIN_LEN) / 2;
    for i in 0..WIN_LEN {
        win[left + i] = 0.5 - 0.5 * (2.0 * PI * (i as f64) / (WIN_LEN as f64)).cos();
    }

    let mut log_mel = vec![0.0f32; N_MELS * n_frames];
    let mut re = [0.0f64; N_FFT];
    let mut im = [0.0f64; N_FFT];
    let mut power = [0.0f32; N_FREQS];
    let eps = 2.0_f32.powi(-24);

    for f in 0..n_frames {
        let start = f * HOP_LEN;
        for i in 0..N_FFT {
            re[i] = (x_pad[start + i] as f64) * win[i];
            im[i] = 0.0;
        }
        fft_radix2_inplace(&mut re, &mut im);
        for k in 0..N_FREQS {
            power[k] = (re[k] * re[k] + im[k] * im[k]) as f32;
        }
        for m in 0..N_MELS {
            let row = &mel_fb[m * N_FREQS..(m + 1) * N_FREQS];
            let mut acc = 0.0f32;
            for k in 0..N_FREQS {
                acc += row[k] * power[k];
            }
            log_mel[m * n_frames + f] = (acc + eps).ln();
        }
    }

    // Per-feature mean/std normalization (ddof=1 matches NeMo).
    let denom = if n_frames > 1 {
        (n_frames - 1) as f64
    } else {
        1.0
    };
    for m in 0..N_MELS {
        let row = &mut log_mel[m * n_frames..(m + 1) * n_frames];
        let mean: f64 = row.iter().map(|&v| v as f64).sum::<f64>() / (n_frames as f64);
        let var: f64 = row
            .iter()
            .map(|&v| {
                let d = (v as f64) - mean;
                d * d
            })
            .sum::<f64>()
            / denom;
        let std = var.sqrt() as f32 + 1e-5;
        let mean_f32 = mean as f32;
        for v in row.iter_mut() {
            *v = (*v - mean_f32) / std;
        }
    }

    let arr = Array3::from_shape_vec((1, N_MELS, n_frames), log_mel)
        .expect("mel spectrogram shape matches buffer");
    (arr, n_frames)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::capture::decode_audio_input;

    #[test]
    fn whisper_hinglish_swift_live_transcribes_hv2a_clip_and_unloads_cleanly() {
        let paths = VoiceModelPaths::discover(None);
        if !paths.whisper_server_exe.is_file() || !paths.whisper_swift_ggml.is_file() {
            return;
        }
        let Some(clip) = paths.hv2a_audio_clip("audio/clean/hv2a-txt-0001__hi_in_swara__clean.wav")
        else {
            return;
        };

        let audio = decode_audio_input(Some(&clip.to_string_lossy()), None, None, None)
            .expect("decode wav");

        let mut engine = AsrEngine::new();
        assert!(!engine.is_loaded());

        let res = engine
            .transcribe(&paths, &audio, AsrBackend::WhisperHinglishSwift, "hi", 4)
            .expect("whisper-hinglish-swift transcribe");

        assert!(engine.is_loaded());
        assert_eq!(engine.active_backend(), Some(AsrBackend::WhisperHinglishSwift));
        assert!(engine.child_pid().is_some());

        let lower = res.text.to_ascii_lowercase();
        assert!(
            lower.contains("delhi") && lower.contains("train"),
            "unexpected transcript: '{}'",
            res.text
        );
        assert!(res.confidence > 0.5);
        assert!(res.rtf > 0.0 && res.rtf < 2.0);

        // Unload terminates JobObject and drops whisper-server.exe immediately.
        assert!(engine.unload());
        assert!(!engine.is_loaded());
        assert!(engine.child_pid().is_none());
    }

    #[test]
    fn indicconformer_onnx_live_transcribes_hindi_via_ort() {
        let paths = VoiceModelPaths::discover(None);
        if !paths.indicconformer_onnx.is_file()
            || !paths.indicconformer_vocab.is_file()
            || paths.onnxruntime_dll.is_none()
        {
            return;
        }
        let Some(clip) = paths.hv2a_audio_clip("audio/clean/hv2a-txt-0001__hi_in_swara__clean.wav")
        else {
            return;
        };

        let audio = decode_audio_input(Some(&clip.to_string_lossy()), None, None, None)
            .expect("decode wav");

        let mut engine = AsrEngine::new();
        let res = engine
            .transcribe(&paths, &audio, AsrBackend::IndicConformerHiOnnx, "hi", 4)
            .expect("indicconformer-hi-onnx transcribe");

        assert_eq!(res.backend, AsrBackend::IndicConformerHiOnnx);
        assert_eq!(res.language, "hi-Deva");
        assert!(
            !res.text.trim().is_empty(),
            "indicconformer should emit non-empty Devanagari transcript"
        );
        assert!(
            res.text.chars().any(|c| ('\u{0900}'..='\u{097F}').contains(&c)),
            "expected Devanagari characters in '{}'",
            res.text
        );
        assert!(engine.unload());
        assert!(!engine.is_loaded());
    }
}
