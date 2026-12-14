//! Karta native voice pipeline (`cpal` WASAPI capture, WASAPI playback interlock,
//! Silero VAD v5 via `ort`, on-demand Hinglish ASR, Piper Hindi ONNX TTS via `ort`,
//! and on-demand RAM lifecycle manager — §2.5, §3, §5.4).
//!
//! Process hygiene invariant: ZERO bytes are ever written to `stdout`. All ONNX Runtime
//! diagnostics and lifecycle notices are routed strictly to `stderr` (or suppressed).

pub mod asr;
pub mod audio_playback;
pub mod capture;
pub mod lifecycle;
pub mod tts;
pub mod vad;

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

/// JSON-RPC error code for voice subsystem failures.
pub const RPC_ERR_VOICE_FAILED: i32 = -32030;

/// Process-wide flag flipped while `karta-native-host` itself is actively rendering TTS
/// audio through `cpal` so §5.4's playback interlock stays accurate even on headless devices.
static HOST_TTS_PLAYING: AtomicBool = AtomicBool::new(false);

pub fn set_host_tts_playing(active: bool) {
    HOST_TTS_PLAYING.store(active, Ordering::SeqCst);
}

pub fn is_host_tts_playing() -> bool {
    HOST_TTS_PLAYING.load(Ordering::SeqCst)
}

/// Resolved filesystem paths for Karta's local voice models, runtime DLLs, and binaries.
#[derive(Debug, Clone)]
pub struct VoiceModelPaths {
    pub silero_vad_onnx: PathBuf,
    pub whisper_server_exe: PathBuf,
    pub whisper_swift_ggml: PathBuf,
    pub indicconformer_onnx: PathBuf,
    pub indicconformer_vocab: PathBuf,
    pub piper_onnx: PathBuf,
    pub piper_json: PathBuf,
    pub onnxruntime_dll: Option<PathBuf>,
}

impl VoiceModelPaths {
    /// Discovers voice model and runtime DLL paths from an explicit override directory,
    /// `KARTA_VOICE_MODELS_DIR`, or ancestor workspace lookup from CWD / current executable.
    pub fn discover(override_dir: Option<&Path>) -> Self {
        let voice_models_dir = override_dir
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("KARTA_VOICE_MODELS_DIR")
                    .filter(|v| !v.is_empty())
                    .map(PathBuf::from)
            })
            .or_else(|| {
                find_relative_in_ancestors(&[
                    "bench/hv2a/data/voice-models",
                    "karta/bench/hv2a/data/voice-models",
                ])
            })
            .unwrap_or_else(|| PathBuf::from("bench/hv2a/data/voice-models"));

        let data_dir = voice_models_dir
            .parent()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("bench/hv2a/data"));

        let asr_models_dir = {
            let sibling = data_dir.join("asr-models");
            if sibling.is_dir() {
                sibling
            } else {
                find_relative_in_ancestors(&[
                    "bench/hv2a/data/asr-models",
                    "karta/bench/hv2a/data/asr-models",
                ])
                .unwrap_or(sibling)
            }
        };

        let whisper_server_exe = {
            let direct = voice_models_dir.join("whisper-cpp").join("whisper-server.exe");
            let release = voice_models_dir
                .join("whisper-cpp")
                .join("Release")
                .join("whisper-server.exe");
            if !direct.is_file() && release.is_file() {
                release
            } else {
                direct
            }
        };

        let onnxruntime_dll = discover_onnxruntime_dll(&voice_models_dir);

        Self {
            silero_vad_onnx: voice_models_dir.join("silero-vad").join("silero_vad.onnx"),
            whisper_server_exe,
            whisper_swift_ggml: voice_models_dir
                .join("whisper-hinglish-swift")
                .join("ggml-hinglish-swift-q5_1.bin"),
            indicconformer_onnx: asr_models_dir
                .join("indicconformer-hi-onnx")
                .join("model.int8.onnx"),
            indicconformer_vocab: asr_models_dir
                .join("indicconformer-hi-onnx")
                .join("vocab.txt"),
            piper_onnx: voice_models_dir
                .join("piper-hi")
                .join("hi_IN-pratham-medium.onnx"),
            piper_json: voice_models_dir
                .join("piper-hi")
                .join("hi_IN-pratham-medium.onnx.json"),
            onnxruntime_dll,
        }
    }

    #[cfg(test)]
    pub fn hv2a_audio_clip(&self, rel: &str) -> Option<PathBuf> {
        // silero_vad_onnx lives at <hv2a>/data/voice-models/silero-vad/silero_vad.onnx
        let hv2a = self
            .silero_vad_onnx
            .parent()?
            .parent()?
            .parent()?
            .parent()?;
        Some(hv2a.join(rel)).filter(|p| p.is_file())
    }
}

fn find_relative_in_ancestors(rel_candidates: &[&str]) -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            roots.push(dir.to_path_buf());
        }
    }

    for start in roots {
        let mut cur: Option<&Path> = Some(start.as_path());
        for _ in 0..8 {
            let Some(dir) = cur else { break };
            for rel in rel_candidates {
                let candidate = dir.join(rel);
                if candidate.exists() {
                    return Some(candidate);
                }
            }
            cur = dir.parent();
        }
    }
    None
}

fn discover_onnxruntime_dll(voice_models_dir: &Path) -> Option<PathBuf> {
    if let Some(env_path) = std::env::var_os("ORT_DYLIB_PATH").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(env_path);
        if p.is_file() {
            return Some(p);
        }
    }

    let local_candidates = [
        voice_models_dir.join("onnxruntime").join("onnxruntime.dll"),
        voice_models_dir.join("onnxruntime.dll"),
    ];
    for c in local_candidates {
        if c.is_file() {
            return Some(c);
        }
    }

    if let Some(dir) = std::env::current_exe().ok().as_deref().and_then(Path::parent) {
        let side_by_side = dir.join("onnxruntime.dll");
        if side_by_side.is_file() {
            return Some(side_by_side);
        }
    }

    find_relative_in_ancestors(&[
        ".venv/Lib/site-packages/onnxruntime/capi/onnxruntime.dll",
        "karta/.venv/Lib/site-packages/onnxruntime/capi/onnxruntime.dll",
    ])
}

/// Process-singleton ONNX Runtime environment (lazily loaded via `load-dynamic` on first
/// VAD / ONNX ASR / ONNX TTS call; redirects all ORT warnings/errors strictly to `stderr`).
static ORT_ENV: OnceLock<Result<ort::environment::Environment, String>> = OnceLock::new();

pub fn get_ort_environment(
    paths: &VoiceModelPaths,
) -> Result<&'static ort::environment::Environment, String> {
    let res = ORT_ENV.get_or_init(|| {
        let dll_path = paths.onnxruntime_dll.clone().ok_or_else(|| {
            "onnxruntime.dll not found (checked ORT_DYLIB_PATH, voice-models/onnxruntime, and .venv)"
                .to_string()
        })?;

        let logger: ort::logging::LoggerFunction = Arc::new(
            |level: ort::logging::LogLevel,
             category: &str,
             _id: &str,
             _code_location: &str,
             message: &str| {
                // Only forward errors/fatals to stderr; NEVER write to stdout!
                if matches!(
                    level,
                    ort::logging::LogLevel::Error | ort::logging::LogLevel::Fatal
                ) {
                    let _ = writeln!(std::io::stderr(), "[ort:{category}] {message}");
                }
            },
        );

        let builder = ort::init_from(&dll_path)
            .map_err(|e| format!("Failed to load onnxruntime DLL '{}': {e}", dll_path.display()))?;

        builder
            .with_name("karta-native-host-voice")
            .with_telemetry(false)
            .with_logger(logger)
            .build()
            .map_err(|e| format!("Failed to initialize ONNX Runtime environment: {e}"))
    });

    match res {
        Ok(env) => Ok(env),
        Err(err) => Err(err.clone()),
    }
}
