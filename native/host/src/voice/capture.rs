//! Audio device enumeration, WASAPI mic capture, WAV/PCM16 decoding & resampling,
//! and optional `cpal` audio playback (§3).

use base64::Engine as _;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, StreamConfig};
use serde::{Deserialize, Serialize};
use std::io::Cursor;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const DEFAULT_TARGET_SAMPLE_RATE: u32 = 16_000;
const MIN_CAPTURE_MS: u64 = 200;
const MAX_CAPTURE_MS: u64 = 60_000;
const DEFAULT_CAPTURE_MS: u64 = 5_000;

/// Matches `VoiceDeviceInfoSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub channels: u16,
    pub sample_rate: u32,
    pub direction: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDevicesResult {
    pub devices: Vec<VoiceDeviceInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_input_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_output_id: Option<String>,
}

/// Request options for `voice.capture_mic`.
#[derive(Debug, Clone)]
pub struct CaptureMicRequest {
    pub max_duration_ms: u64,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub target_sample_rate: u32,
}

impl Default for CaptureMicRequest {
    fn default() -> Self {
        Self {
            max_duration_ms: DEFAULT_CAPTURE_MS,
            device_id: None,
            device_name: None,
            target_sample_rate: DEFAULT_TARGET_SAMPLE_RATE,
        }
    }
}

/// Matches `VoiceCaptureResultSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCaptureResult {
    pub wav_base64: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub duration_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
}

/// Normalized 16 kHz mono f32 audio buffer ready for VAD and ASR.
#[derive(Debug, Clone)]
pub struct AudioBuffer {
    pub samples_16k: Vec<f32>,
    pub sample_rate: u32,
    pub duration_ms: f64,
}

fn build_device_info(
    dev: &cpal::Device,
    direction: &str,
    default_id: Option<&str>,
) -> VoiceDeviceInfo {
    let fallback_name = if direction == "input" {
        "Unknown Input Device"
    } else {
        "Unknown Output Device"
    };
    let name = dev
        .description()
        .map(|d| d.name().to_string())
        .unwrap_or_else(|_| fallback_name.to_string());
    let id = dev
        .id()
        .map(|i| i.to_string())
        .unwrap_or_else(|_| format!("{direction}:{name}"));
    let is_default = default_id == Some(id.as_str());
    let cfg_res = if direction == "input" {
        dev.default_input_config()
    } else {
        dev.default_output_config()
    };
    let default_pair = if direction == "input" {
        (1, DEFAULT_TARGET_SAMPLE_RATE)
    } else {
        (2, 48_000)
    };
    let (channels, sample_rate) = cfg_res
        .map(|cfg| (cfg.channels().max(1), cfg.sample_rate().max(8_000)))
        .unwrap_or(default_pair);

    VoiceDeviceInfo {
        id,
        name,
        is_default,
        channels,
        sample_rate,
        direction: direction.to_string(),
    }
}

/// Enumerates WASAPI audio devices via `cpal`.
pub fn list_devices(direction_filter: Option<&str>) -> Result<ListDevicesResult, String> {
    let host = cpal::default_host();
    let want_input = matches!(direction_filter, None | Some("all") | Some("input"));
    let want_output = matches!(direction_filter, None | Some("all") | Some("output"));

    let default_input_id = host
        .default_input_device()
        .and_then(|d| d.id().ok())
        .map(|id| id.to_string());
    let default_output_id = host
        .default_output_device()
        .and_then(|d| d.id().ok())
        .map(|id| id.to_string());

    let mut devices = Vec::new();

    if want_input {
        if let Ok(iter) = host.input_devices() {
            devices.extend(
                iter.map(|dev| build_device_info(&dev, "input", default_input_id.as_deref())),
            );
        }
    }

    if want_output {
        if let Ok(iter) = host.output_devices() {
            devices.extend(
                iter.map(|dev| build_device_info(&dev, "output", default_output_id.as_deref())),
            );
        }
    }

    Ok(ListDevicesResult {
        devices,
        default_input_id,
        default_output_id,
    })
}

fn select_input_device(
    host: &cpal::Host,
    device_id: Option<&str>,
    device_name: Option<&str>,
) -> Result<cpal::Device, String> {
    if device_id.is_none() && device_name.is_none() {
        return host.default_input_device().ok_or_else(|| {
            "No microphone input device is attached or enabled on this PC".to_string()
        });
    }

    let iter = host
        .input_devices()
        .map_err(|_| "Requested microphone device was not found".to_string())?;
    for dev in iter {
        let id_match = device_id
            .is_some_and(|want| dev.id().ok().map(|i| i.to_string()).as_deref() == Some(want));
        let name_match = device_name.is_some_and(|want| {
            dev.description().ok().is_some_and(|d| {
                d.name()
                    .to_ascii_lowercase()
                    .contains(&want.to_ascii_lowercase())
            })
        });
        if id_match || name_match {
            return Ok(dev);
        }
    }
    Err("Requested microphone device was not found".to_string())
}

/// Captures bounded audio from the selected (or default) WASAPI microphone, resamples to
/// mono `target_sample_rate` (default 16 kHz), and returns base64-encoded PCM16 WAV.
pub fn capture_mic(req: &CaptureMicRequest) -> Result<VoiceCaptureResult, String> {
    let host = cpal::default_host();
    let duration_ms = req.max_duration_ms.clamp(MIN_CAPTURE_MS, MAX_CAPTURE_MS);
    let target_sr = if req.target_sample_rate == 0 {
        DEFAULT_TARGET_SAMPLE_RATE
    } else {
        req.target_sample_rate
    };

    let device = select_input_device(&host, req.device_id.as_deref(), req.device_name.as_deref())?;

    let device_name = device
        .description()
        .map(|d| d.name().to_string())
        .unwrap_or_else(|_| "Default Microphone".to_string());

    let supported_cfg = device
        .default_input_config()
        .map_err(|e| format!("Microphone '{device_name}' has no supported input format: {e}"))?;

    let in_channels = supported_cfg.channels().max(1) as usize;
    let in_sr = supported_cfg.sample_rate();
    let sample_format = supported_cfg.sample_format();
    let stream_cfg: StreamConfig = supported_cfg.into();

    let captured_mono = Arc::new(Mutex::new(Vec::<f32>::with_capacity(
        (in_sr as usize * duration_ms as usize) / 1000,
    )));
    let stream_err = Arc::new(Mutex::new(Option::<String>::None));

    let buf_clone = Arc::clone(&captured_mono);
    let err_clone = Arc::clone(&stream_err);
    let err_fn = move |err: cpal::Error| {
        if let Ok(mut g) = err_clone.lock() {
            *g = Some(err.to_string());
        }
    };

    let stream = match sample_format {
        SampleFormat::F32 => device
            .build_input_stream(
                stream_cfg,
                move |data: &[f32], _| {
                    if let Ok(mut out) = buf_clone.lock() {
                        push_interleaved_to_mono_f32(data, in_channels, &mut out);
                    }
                },
                err_fn,
                None,
            )
            .map_err(|e| format!("Failed to open F32 WASAPI mic stream: {e}"))?,
        SampleFormat::I16 => device
            .build_input_stream(
                stream_cfg,
                move |data: &[i16], _| {
                    if let Ok(mut out) = buf_clone.lock() {
                        for frame in data.chunks(in_channels) {
                            let sum: f32 = frame.iter().map(|&s| s as f32 / 32768.0).sum();
                            out.push(sum / frame.len() as f32);
                        }
                    }
                },
                err_fn,
                None,
            )
            .map_err(|e| format!("Failed to open I16 WASAPI mic stream: {e}"))?,
        SampleFormat::U16 => device
            .build_input_stream(
                stream_cfg,
                move |data: &[u16], _| {
                    if let Ok(mut out) = buf_clone.lock() {
                        for frame in data.chunks(in_channels) {
                            let sum: f32 = frame
                                .iter()
                                .map(|&s| (s as f32 - 32768.0) / 32768.0)
                                .sum();
                            out.push(sum / frame.len() as f32);
                        }
                    }
                },
                err_fn,
                None,
            )
            .map_err(|e| format!("Failed to open U16 WASAPI mic stream: {e}"))?,
        other => {
            return Err(format!(
                "Unsupported microphone sample format '{other:?}' on '{device_name}'"
            ));
        }
    };

    stream
        .play()
        .map_err(|e| format!("Failed to start WASAPI capture on '{device_name}': {e}"))?;

    let started = Instant::now();
    let target_dur = Duration::from_millis(duration_ms);
    while started.elapsed() < target_dur {
        std::thread::sleep(Duration::from_millis(20));
        if stream_err.lock().ok().is_some_and(|g| g.is_some()) {
            break;
        }
    }

    drop(stream);

    if let Some(err) = stream_err.lock().ok().and_then(|g| g.clone()) {
        return Err(format!("WASAPI microphone capture error: {err}"));
    }

    let raw_mono = captured_mono
        .lock()
        .map_err(|_| "Capture buffer lock poisoned".to_string())?
        .clone();

    if raw_mono.is_empty() {
        return Err(format!(
            "Microphone '{device_name}' produced 0 audio samples during {duration_ms}ms capture"
        ));
    }

    let resampled = resample_mono(&raw_mono, in_sr, target_sr);
    let actual_duration_ms = (resampled.len() as f64 / target_sr as f64) * 1000.0;
    let wav_bytes = encode_wav_pcm16(&resampled, target_sr)?;
    let wav_base64 = base64::engine::general_purpose::STANDARD.encode(&wav_bytes);

    Ok(VoiceCaptureResult {
        wav_base64,
        sample_rate: target_sr,
        channels: 1,
        duration_ms: actual_duration_ms,
        device_name: Some(device_name),
    })
}

fn push_interleaved_to_mono_f32(data: &[f32], channels: usize, out: &mut Vec<f32>) {
    if channels <= 1 {
        out.extend_from_slice(data);
        return;
    }
    for frame in data.chunks(channels) {
        let sum: f32 = frame.iter().copied().sum();
        out.push(sum / frame.len() as f32);
    }
}

/// Decodes audio from `wav_path`, `wav_base64`, or `pcm16_base64` into 16 kHz mono f32.
pub fn decode_audio_input(
    wav_path: Option<&str>,
    wav_base64: Option<&str>,
    pcm16_base64: Option<&str>,
    sample_rate_hint: Option<u32>,
) -> Result<AudioBuffer, String> {
    if let Some(path_str) = wav_path.map(str::trim).filter(|s| !s.is_empty()) {
        let path = Path::new(path_str);
        let bytes = std::fs::read(path)
            .map_err(|e| format!("Failed to read WAV file '{}': {e}", path.display()))?;
        return decode_wav_bytes_to_16k(&bytes);
    }

    if let Some(b64) = wav_base64.map(str::trim).filter(|s| !s.is_empty()) {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("Invalid wavBase64: {e}"))?;
        return decode_wav_bytes_to_16k(&bytes);
    }

    if let Some(b64) = pcm16_base64.map(str::trim).filter(|s| !s.is_empty()) {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("Invalid pcm16Base64: {e}"))?;
        if bytes.len() % 2 != 0 {
            return Err("pcm16Base64 byte length must be even".to_string());
        }
        let sr = sample_rate_hint.unwrap_or(DEFAULT_TARGET_SAMPLE_RATE);
        if sr == 0 {
            return Err("sampleRate must be > 0".to_string());
        }
        let mono: Vec<f32> = bytes
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
            .collect();
        let samples_16k = resample_mono(&mono, sr, DEFAULT_TARGET_SAMPLE_RATE);
        let duration_ms = (samples_16k.len() as f64 / DEFAULT_TARGET_SAMPLE_RATE as f64) * 1000.0;
        return Ok(AudioBuffer {
            samples_16k,
            sample_rate: DEFAULT_TARGET_SAMPLE_RATE,
            duration_ms,
        });
    }

    Err("Audio input requires one of 'wavPath', 'wavBase64', or 'pcm16Base64'".to_string())
}

/// Decodes arbitrary RIFF/WAVE bytes (PCM 16/24/32 or IEEE float 32, mono or multi-channel)
/// into 16 kHz mono f32 samples.
pub fn decode_wav_bytes_to_16k(wav_bytes: &[u8]) -> Result<AudioBuffer, String> {
    let mut reader = hound::WavReader::new(Cursor::new(wav_bytes))
        .map_err(|e| format!("Failed to parse WAV header: {e}"))?;
    let spec = reader.spec();
    let channels = spec.channels.max(1) as usize;
    let sr = spec.sample_rate;
    if sr == 0 {
        return Err("Invalid WAV sample rate 0".to_string());
    }

    let raw_f32: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader
            .samples::<f32>()
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to decode float WAV samples: {e}"))?,
        hound::SampleFormat::Int => {
            let max_amp = ((1_i64 << (spec.bits_per_sample.saturating_sub(1).min(31))) as f32)
                .max(1.0);
            reader
                .samples::<i32>()
                .map(|r| r.map(|v| (v as f32 / max_amp).clamp(-1.0, 1.0)))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("Failed to decode integer WAV samples: {e}"))?
        }
    };

    let mut mono = Vec::with_capacity(raw_f32.len() / channels + 1);
    push_interleaved_to_mono_f32(&raw_f32, channels, &mut mono);

    let samples_16k = resample_mono(&mono, sr, DEFAULT_TARGET_SAMPLE_RATE);
    let duration_ms = (samples_16k.len() as f64 / DEFAULT_TARGET_SAMPLE_RATE as f64) * 1000.0;

    Ok(AudioBuffer {
        samples_16k,
        sample_rate: DEFAULT_TARGET_SAMPLE_RATE,
        duration_ms,
    })
}

/// Resamples mono f32 audio from `src_sr` to `dst_sr` with simple low-pass averaging
/// when downsampling and linear interpolation.
pub fn resample_mono(samples: &[f32], src_sr: u32, dst_sr: u32) -> Vec<f32> {
    if samples.is_empty() || src_sr == 0 || dst_sr == 0 {
        return Vec::new();
    }
    if src_sr == dst_sr {
        return samples.to_vec();
    }

    let ratio = src_sr as f64 / dst_sr as f64;
    let out_len = ((samples.len() as f64) / ratio).round().max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);

    if ratio > 1.0 {
        // Box-filter neighborhood average around the mapped center to suppress aliasing.
        let half_window = (ratio * 0.5).max(0.5);
        for i in 0..out_len {
            let center = (i as f64 + 0.5) * ratio - 0.5;
            let start = (center - half_window).floor().max(0.0) as usize;
            let end = ((center + half_window).ceil() as usize).min(samples.len().saturating_sub(1));
            if start >= end {
                out.push(samples[start.min(samples.len() - 1)]);
            } else {
                let mut sum = 0.0f64;
                let mut count = 0usize;
                for &s in &samples[start..=end] {
                    sum += s as f64;
                    count += 1;
                }
                out.push((sum / count.max(1) as f64) as f32);
            }
        }
    } else {
        // Linear interpolation for upsampling.
        let last_idx = samples.len() - 1;
        for i in 0..out_len {
            let pos = i as f64 * ratio;
            let idx = (pos.floor() as usize).min(last_idx);
            let next = (idx + 1).min(last_idx);
            let frac = (pos - idx as f64) as f32;
            out.push(samples[idx] * (1.0 - frac) + samples[next] * frac);
        }
    }

    out
}

/// Encodes mono f32 audio (`[-1.0, 1.0]`) into valid 16-bit PCM RIFF/WAVE bytes.
pub fn encode_wav_pcm16(samples: &[f32], sample_rate: u32) -> Result<Vec<u8>, String> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: sample_rate.max(8_000),
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut cursor = Cursor::new(Vec::<u8>::with_capacity(samples.len() * 2 + 44));
    {
        let mut writer = hound::WavWriter::new(&mut cursor, spec)
            .map_err(|e| format!("Failed to create WAV writer: {e}"))?;
        for &s in samples {
            let clamped = s.clamp(-1.0, 1.0);
            let q = (clamped * 32767.0).round() as i16;
            writer
                .write_sample(q)
                .map_err(|e| format!("Failed to write WAV sample: {e}"))?;
        }
        writer
            .finalize()
            .map_err(|e| format!("Failed to finalize WAV stream: {e}"))?;
    }
    Ok(cursor.into_inner())
}

/// Plays mono f32 samples through the default WASAPI output device via `cpal`,
/// toggling `HOST_TTS_PLAYING` for §5.4's playback audio interlock while rendering.
pub fn play_audio_samples(samples: &[f32], sample_rate: u32) -> Result<(), String> {
    if samples.is_empty() {
        return Ok(());
    }

    struct PlayingGuard;
    impl Drop for PlayingGuard {
        fn drop(&mut self) {
            super::set_host_tts_playing(false);
        }
    }

    let host = cpal::default_host();
    let device = host
        .default_output_device()
        .ok_or_else(|| "No audio output device available for TTS playback".to_string())?;
    let supported_cfg = device
        .default_output_config()
        .map_err(|e| format!("No supported audio output configuration: {e}"))?;

    let out_channels = supported_cfg.channels().max(1) as usize;
    let out_sr = supported_cfg.sample_rate();
    let sample_format = supported_cfg.sample_format();
    let stream_cfg: StreamConfig = supported_cfg.into();

    let resampled = Arc::new(resample_mono(samples, sample_rate, out_sr));
    let total_frames = resampled.len();
    let pos = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let samples_clone = Arc::clone(&resampled);
    let pos_clone = Arc::clone(&pos);
    let err_fn = |_err: cpal::Error| {};

    super::set_host_tts_playing(true);
    let _guard = PlayingGuard;

    let stream = match sample_format {
        SampleFormat::F32 => device
            .build_output_stream(
                stream_cfg,
                move |data: &mut [f32], _| {
                    let mut idx = pos_clone.load(std::sync::atomic::Ordering::Relaxed);
                    for frame in data.chunks_mut(out_channels) {
                        let v = if idx < samples_clone.len() {
                            let s = samples_clone[idx];
                            idx += 1;
                            s
                        } else {
                            0.0
                        };
                        for ch in frame.iter_mut() {
                            *ch = v;
                        }
                    }
                    pos_clone.store(idx, std::sync::atomic::Ordering::Relaxed);
                },
                err_fn,
                None,
            )
            .map_err(|e| format!("Failed to open F32 WASAPI output stream: {e}"))?,
        SampleFormat::I16 => device
            .build_output_stream(
                stream_cfg,
                move |data: &mut [i16], _| {
                    let mut idx = pos_clone.load(std::sync::atomic::Ordering::Relaxed);
                    for frame in data.chunks_mut(out_channels) {
                        let v = if idx < samples_clone.len() {
                            let s = (samples_clone[idx].clamp(-1.0, 1.0) * 32767.0) as i16;
                            idx += 1;
                            s
                        } else {
                            0
                        };
                        for ch in frame.iter_mut() {
                            *ch = v;
                        }
                    }
                    pos_clone.store(idx, std::sync::atomic::Ordering::Relaxed);
                },
                err_fn,
                None,
            )
            .map_err(|e| format!("Failed to open I16 WASAPI output stream: {e}"))?,
        other => {
            return Err(format!("Unsupported output sample format '{other:?}'"));
        }
    };

    stream
        .play()
        .map_err(|e| format!("Failed to start WASAPI playback: {e}"))?;

    let expected_ms = ((total_frames as f64 / out_sr as f64) * 1000.0).ceil() as u64 + 150;
    let deadline = Instant::now() + Duration::from_millis(expected_ms.min(30_000));
    while Instant::now() < deadline {
        if pos.load(std::sync::atomic::Ordering::Relaxed) >= total_frames {
            std::thread::sleep(Duration::from_millis(80));
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    drop(stream);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_encode_decode_and_resample_roundtrip() {
        // 0.25s of 440 Hz sine at 48 kHz -> encode -> decode_to_16k -> ~4000 samples.
        let sr = 48_000u32;
        let len = (sr / 4) as usize;
        let sine: Vec<f32> = (0..len)
            .map(|i| (2.0 * std::f32::consts::PI * 440.0 * (i as f32 / sr as f32)).sin() * 0.5)
            .collect();

        let wav = encode_wav_pcm16(&sine, sr).expect("encode wav");
        assert_eq!(&wav[..4], b"RIFF");

        let decoded = decode_wav_bytes_to_16k(&wav).expect("decode wav");
        assert_eq!(decoded.sample_rate, 16_000);
        assert!((decoded.samples_16k.len() as i32 - 4_000).abs() <= 4);
        assert!((decoded.duration_ms - 250.0).abs() < 2.0);
        let max_abs = decoded
            .samples_16k
            .iter()
            .fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(max_abs > 0.35 && max_abs < 0.65);
    }

    #[test]
    fn list_devices_runs_without_panicking() {
        let res = list_devices(Some("all")).expect("list_devices");
        for d in &res.devices {
            assert!(!d.id.is_empty());
            assert!(!d.name.is_empty());
            assert!(d.channels >= 1);
            assert!(d.sample_rate >= 8_000);
            assert!(d.direction == "input" || d.direction == "output");
        }
    }
}
