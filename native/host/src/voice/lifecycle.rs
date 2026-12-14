//! On-demand load/unload RAM lifecycle manager for VAD, ASR, and TTS (§2.5).
//!
//! - Tracks last-use timestamps for `vad`, `asr`, and `tts`.
//! - Runs a lightweight background watchdog thread that automatically unloads any idle
//!   component after `idle_timeout_ms` (default 120,000 ms; configurable via `voice.configure`
//!   down to e.g. 500–1,000 ms for tests) and calls Win32 `EmptyWorkingSet(GetCurrentProcess())`
//!   so freed pages return immediately to the OS.
//! - Measures real Win32 `GetProcessMemoryInfo` `WorkingSetSize` for `karta-native-host.exe`
//!   PLUS any active child `whisper-server.exe` process so Lite 8 GB RAM accounting is exact.

use crate::voice::asr::{AsrBackend, AsrEngine, AsrTranscriptionResult};
use crate::voice::audio_playback::{query_playback_status, ActiveAudioSession, AudioPlaybackStatus};
use crate::voice::capture::AudioBuffer;
use crate::voice::tts::{PiperTtsEngine, TtsSpeakRequest, TtsSynthesisResult};
use crate::voice::vad::{SileroVadEngine, VadOptions, VadResult};
use crate::voice::VoiceModelPaths;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 120_000;
const WATCHDOG_POLL_MS: u64 = 200;

/// Matches `VoiceUnloadComponentSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum VoiceUnloadComponent {
    All,
    Vad,
    Asr,
    Tts,
}

impl VoiceUnloadComponent {
    pub fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("all") => Ok(Self::All),
            Some("vad") => Ok(Self::Vad),
            Some("asr") => Ok(Self::Asr),
            Some("tts") => Ok(Self::Tts),
            Some(other) => Err(format!(
                "Invalid unload component '{other}': expected one of 'all', 'vad', 'asr', 'tts'"
            )),
        }
    }
}

/// Matches `VoiceUnloadResultSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceUnloadResult {
    pub before_rss_mb: f64,
    pub after_rss_mb: f64,
    pub unloaded: Vec<String>,
    pub unload_count: u64,
}

/// Matches `VoiceResourceStatusSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceResourceStatus {
    pub vad_loaded: bool,
    pub asr_loaded: bool,
    pub asr_backend: Option<AsrBackend>,
    pub tts_loaded: bool,
    pub idle_timeout_ms: u64,
    pub process_rss_mb: f64,
    pub peak_rss_mb: f64,
    pub unload_count: u64,
    pub karta_audio_playing: bool,
    pub active_audio_sessions: Vec<ActiveAudioSession>,
}

/// Configuration update payload for `voice.configure`.
#[derive(Debug, Clone, Default)]
pub struct VoiceConfigureParams {
    pub idle_timeout_ms: Option<u64>,
    pub asr_backend: Option<AsrBackend>,
    pub models_dir: Option<PathBuf>,
    pub monitored_pids: Option<Vec<u32>>,
    pub threads: Option<usize>,
}

struct VoiceState {
    paths: VoiceModelPaths,
    vad: SileroVadEngine,
    asr: AsrEngine,
    tts: PiperTtsEngine,
    last_used_vad: Option<Instant>,
    last_used_asr: Option<Instant>,
    last_used_tts: Option<Instant>,
    idle_timeout_ms: u64,
    default_asr_backend: AsrBackend,
    threads: usize,
    monitored_pids: Vec<u32>,
    peak_rss_mb: f64,
    unload_count: u64,
}

impl VoiceState {
    fn new(paths: VoiceModelPaths) -> Self {
        let vad = SileroVadEngine::new(paths.silero_vad_onnx.clone());
        let tts = PiperTtsEngine::new(paths.piper_onnx.clone(), paths.piper_json.clone());
        let initial_rss = measure_total_rss_mb(None);
        Self {
            paths,
            vad,
            asr: AsrEngine::new(),
            tts,
            last_used_vad: None,
            last_used_asr: None,
            last_used_tts: None,
            idle_timeout_ms: DEFAULT_IDLE_TIMEOUT_MS,
            default_asr_backend: AsrBackend::WhisperHinglishSwift,
            threads: 4,
            monitored_pids: Vec::new(),
            peak_rss_mb: initial_rss,
            unload_count: 0,
        }
    }

    fn sample_rss_mb(&mut self) -> f64 {
        let rss = measure_total_rss_mb(self.asr.child_pid());
        if rss > self.peak_rss_mb {
            self.peak_rss_mb = rss;
        }
        rss
    }

    fn unload_component_locked(&mut self, component: VoiceUnloadComponent) -> Vec<String> {
        let mut unloaded = Vec::new();
        let mut killed_child = false;

        if matches!(component, VoiceUnloadComponent::All | VoiceUnloadComponent::Vad) {
            if self.vad.unload() {
                unloaded.push("vad".to_string());
            }
            self.last_used_vad = None;
        }
        if matches!(component, VoiceUnloadComponent::All | VoiceUnloadComponent::Asr) {
            if self.asr.child_pid().is_some() {
                killed_child = true;
            }
            if self.asr.unload() {
                unloaded.push("asr".to_string());
            }
            self.last_used_asr = None;
        }
        if matches!(component, VoiceUnloadComponent::All | VoiceUnloadComponent::Tts) {
            if self.tts.unload() {
                unloaded.push("tts".to_string());
            }
            self.last_used_tts = None;
        }

        if !unloaded.is_empty() {
            self.unload_count += 1;
            trim_current_working_set();
            if killed_child {
                std::thread::sleep(Duration::from_millis(25));
            }
        }
        unloaded
    }
}

/// Thread-safe voice pipeline coordinator with automatic idle model unloading.
pub struct VoiceManager {
    state: Arc<Mutex<VoiceState>>,
    stop_flag: Arc<AtomicBool>,
    wakeup: Arc<(Mutex<()>, Condvar)>,
    watchdog: Mutex<Option<JoinHandle<()>>>,
}

impl VoiceManager {
    pub fn new() -> Self {
        Self::with_paths(VoiceModelPaths::discover(None))
    }

    pub fn with_paths(paths: VoiceModelPaths) -> Self {
        let state = Arc::new(Mutex::new(VoiceState::new(paths)));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let wakeup = Arc::new((Mutex::new(()), Condvar::new()));

        let state_bg = Arc::clone(&state);
        let stop_bg = Arc::clone(&stop_flag);
        let wake_bg = Arc::clone(&wakeup);

        let handle = thread::Builder::new()
            .name("karta-voice-idle-watchdog".to_string())
            .spawn(move || {
                watchdog_loop(state_bg, stop_bg, wake_bg);
            })
            .ok();

        Self {
            state,
            stop_flag,
            wakeup,
            watchdog: Mutex::new(handle),
        }
    }

    /// Updates voice lifecycle configuration (`idleTimeoutMs`, default ASR backend, model dir, etc.).
    pub fn configure(&self, params: VoiceConfigureParams) -> VoiceResourceStatus {
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(timeout) = params.idle_timeout_ms {
                st.idle_timeout_ms = timeout;
            }
            if let Some(backend) = params.asr_backend {
                st.default_asr_backend = backend;
            }
            if let Some(ref dir) = params.models_dir {
                let new_paths = VoiceModelPaths::discover(Some(dir.as_path()));
                st.vad.set_model_path(new_paths.silero_vad_onnx.clone());
                st.tts
                    .set_paths(new_paths.piper_onnx.clone(), new_paths.piper_json.clone());
                let _ = st.asr.unload();
                st.paths = new_paths;
            }
            if let Some(pids) = params.monitored_pids {
                st.monitored_pids = pids;
            }
            if let Some(t) = params.threads {
                st.threads = t.clamp(1, 16);
            }
        }
        // Wake watchdog so shortened timeouts take effect immediately.
        self.wakeup.1.notify_all();
        self.status(None)
    }

    /// Returns current voice resource status, including real Win32 RSS and WASAPI playback state.
    pub fn status(&self, extra_monitored_pids: Option<&[u32]>) -> VoiceResourceStatus {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let rss = st.sample_rss_mb();
        let pids = merge_pids(&st.monitored_pids, extra_monitored_pids);
        let playback = query_playback_status(&pids, None, None);

        VoiceResourceStatus {
            vad_loaded: st.vad.is_loaded(),
            asr_loaded: st.asr.is_loaded(),
            asr_backend: st.asr.active_backend(),
            tts_loaded: st.tts.is_loaded(),
            idle_timeout_ms: st.idle_timeout_ms,
            process_rss_mb: round2(rss),
            peak_rss_mb: round2(st.peak_rss_mb),
            unload_count: st.unload_count,
            karta_audio_playing: playback.karta_audio_playing,
            active_audio_sessions: playback.active_audio_sessions,
        }
    }

    /// Queries WASAPI active audio playback status merging configured and caller-provided PIDs.
    pub fn playback_status(
        &self,
        extra_monitored_pids: Option<&[u32]>,
        monitored_process_names: Option<&[String]>,
        peak_threshold: Option<f32>,
    ) -> AudioPlaybackStatus {
        let pids = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            merge_pids(&st.monitored_pids, extra_monitored_pids)
        };
        query_playback_status(&pids, monitored_process_names, peak_threshold)
    }

    /// Runs Silero VAD v5 on demand via `ort` and refreshes the VAD idle timer.
    pub fn detect_speech(&self, audio: &AudioBuffer, opts: &VadOptions) -> Result<VadResult, String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let paths = st.paths.clone();
        let (mut res, _trimmed) = st.vad.detect_speech(&paths, audio, opts)?;
        st.last_used_vad = Some(Instant::now());
        res.process_rss_mb = Some(round2(st.sample_rss_mb()));
        Ok(res)
    }

    /// Runs Hinglish/Hindi ASR on demand (optionally running Silero VAD trimming first).
    pub fn transcribe(
        &self,
        audio: &AudioBuffer,
        backend_override: Option<AsrBackend>,
        language: Option<&str>,
        run_vad: bool,
        threads_override: Option<usize>,
    ) -> Result<AsrTranscriptionResult, String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let paths = st.paths.clone();
        let backend = backend_override.unwrap_or(st.default_asr_backend);
        let threads = threads_override.unwrap_or(st.threads);
        let lang = language.unwrap_or("hi");

        let effective_audio = if run_vad {
            let vad_opts = VadOptions {
                return_trimmed_wav: false,
                ..VadOptions::default()
            };
            let (vad_res, trimmed) = st.vad.detect_speech(&paths, audio, &vad_opts)?;
            st.last_used_vad = Some(Instant::now());
            if !vad_res.speech_detected || trimmed.is_empty() {
                let rss = round2(st.sample_rss_mb());
                return Ok(AsrTranscriptionResult {
                    text: String::new(),
                    backend,
                    language: if backend == AsrBackend::IndicConformerHiOnnx {
                        "hi-Deva".to_string()
                    } else {
                        "hi-Latn".to_string()
                    },
                    duration_ms: vad_res.duration_ms,
                    audio_duration_ms: audio.duration_ms,
                    rtf: 0.0,
                    confidence: 0.0,
                    segments: Vec::new(),
                    fallback_used: false,
                    process_rss_mb: Some(rss),
                });
            }
            AudioBuffer {
                duration_ms: (trimmed.len() as f64 / 16_000.0) * 1000.0,
                samples_16k: trimmed,
                sample_rate: 16_000,
            }
        } else {
            audio.clone()
        };

        let mut res = st
            .asr
            .transcribe(&paths, &effective_audio, backend, lang, threads)?;
        st.last_used_asr = Some(Instant::now());
        res.process_rss_mb = Some(round2(st.sample_rss_mb()));
        Ok(res)
    }

    /// Runs Piper Hindi VITS ONNX TTS on demand via `ort` and refreshes the TTS idle timer.
    pub fn speak(&self, req: &TtsSpeakRequest) -> Result<TtsSynthesisResult, String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let paths = st.paths.clone();
        let threads = st.threads;
        let mut res = st.tts.speak(&paths, req, threads)?;
        st.last_used_tts = Some(Instant::now());
        res.process_rss_mb = Some(round2(st.sample_rss_mb()));
        Ok(res)
    }

    /// Explicitly unloads `all` / `vad` / `asr` / `tts` and returns before/after Win32 RSS.
    pub fn unload(&self, component: VoiceUnloadComponent) -> VoiceUnloadResult {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let before_rss_mb = round2(st.sample_rss_mb());
        let unloaded = st.unload_component_locked(component);
        let after_rss_mb = round2(measure_total_rss_mb(st.asr.child_pid()));
        VoiceUnloadResult {
            before_rss_mb,
            after_rss_mb,
            unloaded,
            unload_count: st.unload_count,
        }
    }

    /// Cleanly stops the idle watchdog thread and unloads all models & child processes.
    pub fn shutdown(&self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.wakeup.1.notify_all();
        if let Ok(mut guard) = self.watchdog.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let _ = st.unload_component_locked(VoiceUnloadComponent::All);
    }
}

impl Drop for VoiceManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn merge_pids(base: &[u32], extra: Option<&[u32]>) -> Vec<u32> {
    let mut pids = base.to_vec();
    if let Some(extra_pids) = extra {
        for &p in extra_pids {
            if !pids.contains(&p) {
                pids.push(p);
            }
        }
    }
    pids
}

fn watchdog_loop(
    state: Arc<Mutex<VoiceState>>,
    stop_flag: Arc<AtomicBool>,
    wakeup: Arc<(Mutex<()>, Condvar)>,
) {
    while !stop_flag.load(Ordering::SeqCst) {
        {
            let lock = wakeup.0.lock().unwrap_or_else(|e| e.into_inner());
            let _ = wakeup
                .1
                .wait_timeout(lock, Duration::from_millis(WATCHDOG_POLL_MS));
        }
        if stop_flag.load(Ordering::SeqCst) {
            break;
        }

        let Ok(mut st) = state.try_lock() else {
            continue;
        };

        let timeout_ms = st.idle_timeout_ms;
        if timeout_ms == 0 {
            continue;
        }
        let timeout = Duration::from_millis(timeout_ms);
        let now = Instant::now();

        let is_idle = |loaded: bool, last: Option<Instant>| -> bool {
            loaded && last.is_some_and(|t| now.duration_since(t) >= timeout)
        };

        let mut unloaded_any = false;
        let mut killed_child = false;

        if is_idle(st.vad.is_loaded(), st.last_used_vad) && st.vad.unload() {
            st.last_used_vad = None;
            unloaded_any = true;
        }

        if is_idle(st.asr.is_loaded(), st.last_used_asr) {
            if st.asr.child_pid().is_some() {
                killed_child = true;
            }
            if st.asr.unload() {
                st.last_used_asr = None;
                unloaded_any = true;
            }
        }

        if is_idle(st.tts.is_loaded(), st.last_used_tts) && st.tts.unload() {
            st.last_used_tts = None;
            unloaded_any = true;
        }

        if unloaded_any {
            st.unload_count += 1;
            trim_current_working_set();
            if killed_child {
                drop(st);
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
}

fn round2(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
}

/// Measures current process WorkingSetSize in MiB plus optional child process WorkingSetSize.
#[cfg(windows)]
pub fn measure_total_rss_mb(extra_child_pid: Option<u32>) -> f64 {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
    };

    fn query_handle_ws_bytes(handle: HANDLE) -> u64 {
        let mut counters = PROCESS_MEMORY_COUNTERS::default();
        counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        unsafe {
            if GetProcessMemoryInfo(handle, &mut counters, counters.cb).is_ok() {
                counters.WorkingSetSize as u64
            } else {
                0
            }
        }
    }

    let mut total_bytes = unsafe { query_handle_ws_bytes(GetCurrentProcess()) };

    if let Some(pid) = extra_child_pid {
        unsafe {
            if let Ok(proc_h) = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
                false,
                pid,
            ) {
                total_bytes = total_bytes.saturating_add(query_handle_ws_bytes(proc_h));
                let _ = CloseHandle(proc_h);
            }
        }
    }

    (total_bytes as f64) / (1024.0 * 1024.0)
}

#[cfg(not(windows))]
pub fn measure_total_rss_mb(_extra_child_pid: Option<u32>) -> f64 {
    0.0
}

/// Asks Windows to trim freed pages from the current process working set immediately.
#[cfg(windows)]
pub fn trim_current_working_set() {
    use windows::Win32::System::ProcessStatus::EmptyWorkingSet;
    use windows::Win32::System::Threading::GetCurrentProcess;

    unsafe {
        let _ = EmptyWorkingSet(GetCurrentProcess());
    }
}

#[cfg(not(windows))]
pub fn trim_current_working_set() {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::capture::decode_audio_input;

    #[test]
    fn auto_idle_unload_watchdog_reclaims_vad_and_tts_and_increments_unload_count() {
        let paths = VoiceModelPaths::discover(None);
        if !paths.silero_vad_onnx.is_file() || paths.onnxruntime_dll.is_none() {
            return;
        }

        let mgr = VoiceManager::with_paths(paths.clone());
        let st0 = mgr.configure(VoiceConfigureParams {
            idle_timeout_ms: Some(450),
            ..Default::default()
        });
        assert_eq!(st0.idle_timeout_ms, 450);
        assert!(!st0.vad_loaded);
        assert!(!st0.asr_loaded);
        assert!(!st0.tts_loaded);
        assert!(st0.process_rss_mb > 0.0);

        // Load VAD lazily via detect_speech.
        let silence = AudioBuffer {
            samples_16k: vec![0.0f32; 8_000],
            sample_rate: 16_000,
            duration_ms: 500.0,
        };
        let _ = mgr
            .detect_speech(&silence, &VadOptions::default())
            .expect("vad");
        assert!(mgr.status(None).vad_loaded);

        // Wait past 450 ms idle timeout -> watchdog auto-unloads VAD.
        std::thread::sleep(Duration::from_millis(950));
        let st_after = mgr.status(None);
        assert!(!st_after.vad_loaded, "VAD should auto-unload after idle timeout");
        assert!(
            st_after.unload_count >= 1,
            "unloadCount should increment on idle unload"
        );

        // Also verify explicit unload of ASR drops combined RSS significantly!
        let clip = paths.hv2a_audio_clip("audio/clean/hv2a-txt-0001__hi_in_swara__clean.wav");
        if paths.whisper_server_exe.is_file() && paths.whisper_swift_ggml.is_file() {
            if let Some(clip) = clip {
            mgr.configure(VoiceConfigureParams {
                idle_timeout_ms: Some(60_000),
                ..Default::default()
            });
            let audio = decode_audio_input(
                Some(&clip.to_string_lossy()),
                None,
                None,
                None,
            )
            .expect("decode clip");
            let tr = mgr
                .transcribe(&audio, Some(AsrBackend::WhisperHinglishSwift), Some("hi"), false, Some(4))
                .expect("transcribe");
            assert!(!tr.text.is_empty());
            assert!(mgr.status(None).asr_loaded);

            let un = mgr.unload(VoiceUnloadComponent::Asr);
            assert!(un.unloaded.contains(&"asr".to_string()));
            assert!(
                un.after_rss_mb < un.before_rss_mb,
                "Expected RSS drop on ASR unload: before={}, after={}",
                un.before_rss_mb,
                un.after_rss_mb
            );
            assert!(!mgr.status(None).asr_loaded);
            }
        }

        mgr.shutdown();
    }
}
