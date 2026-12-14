//! Real Silero VAD v5 inference via `ort` (ONNX Runtime — §2.5, §3).
//!
//! Lazily loads `silero_vad.onnx`, runs stateful 512-sample (32 ms) 16 kHz frames with
//! Silero v5's 64-sample context window, detects speech segments with hysteresis and
//! padding, optionally outputs trimmed speech WAV bytes, and drops the ONNX `Session`
//! cleanly on `unload()`.

use crate::voice::capture::{encode_wav_pcm16, AudioBuffer};
use crate::voice::{get_ort_environment, VoiceModelPaths};
use base64::Engine as _;
use ndarray::{Array2, Array3};
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Instant;

const VAD_SAMPLE_RATE: i64 = 16_000;
const VAD_FRAME_SAMPLES: usize = 512; // 32 ms at 16 kHz
const VAD_CONTEXT_SAMPLES: usize = 64; // Silero VAD v5 context window

/// Matches `VadSegmentSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VadSegment {
    pub start_ms: f64,
    pub end_ms: f64,
    pub confidence: f64,
}

/// Matches `VadResultSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VadResult {
    pub speech_detected: bool,
    pub segments: Vec<VadSegment>,
    pub total_duration_ms: f64,
    pub speech_duration_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trimmed_wav_base64: Option<String>,
    pub duration_ms: f64,
    pub model_loaded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_rss_mb: Option<f64>,
}

/// Options for `voice.vad`.
#[derive(Debug, Clone)]
pub struct VadOptions {
    pub threshold: f32,
    pub min_speech_ms: f64,
    pub min_silence_ms: f64,
    pub pad_ms: f64,
    pub return_trimmed_wav: bool,
}

impl Default for VadOptions {
    fn default() -> Self {
        Self {
            threshold: 0.45,
            min_speech_ms: 150.0,
            min_silence_ms: 250.0,
            pad_ms: 120.0,
            return_trimmed_wav: true,
        }
    }
}

/// Lazily loaded Silero VAD v5 ONNX engine.
pub struct SileroVadEngine {
    model_path: PathBuf,
    session: Option<Session>,
}

impl SileroVadEngine {
    pub fn new(model_path: PathBuf) -> Self {
        Self {
            model_path,
            session: None,
        }
    }

    pub fn set_model_path(&mut self, model_path: PathBuf) {
        if self.model_path != model_path {
            self.session = None;
            self.model_path = model_path;
        }
    }

    pub fn is_loaded(&self) -> bool {
        self.session.is_some()
    }

    /// Drops the ONNX Runtime session immediately to release memory.
    pub fn unload(&mut self) -> bool {
        self.session.take().is_some()
    }

    fn ensure_loaded(&mut self, paths: &VoiceModelPaths) -> Result<&mut Session, String> {
        if self.session.is_none() {
            if !self.model_path.is_file() {
                return Err(format!(
                    "Silero VAD ONNX model not found at '{}'",
                    self.model_path.display()
                ));
            }
            let env = get_ort_environment(paths)?;
            let sess = Session::builder(env)
                .map_err(|e| format!("Failed to create Silero VAD SessionBuilder: {e}"))?
                .with_optimization_level(GraphOptimizationLevel::Level3)
                .map_err(|e| format!("Failed to set VAD opt level: {e}"))?
                .with_intra_threads(1)
                .map_err(|e| format!("Failed to set VAD intra threads: {e}"))?
                .with_inter_threads(1)
                .map_err(|e| format!("Failed to set VAD inter threads: {e}"))?
                .commit_from_file(&self.model_path)
                .map_err(|e| {
                    format!(
                        "Failed to load Silero VAD ONNX model '{}': {e}",
                        self.model_path.display()
                    )
                })?;
            self.session = Some(sess);
        }
        Ok(self.session.as_mut().expect("session initialized above"))
    }

    /// Runs Silero VAD v5 frame-by-frame over 16 kHz mono audio and extracts speech segments
    /// plus trimmed PCM16 WAV audio (also returning the raw trimmed f32 samples for ASR).
    pub fn detect_speech(
        &mut self,
        paths: &VoiceModelPaths,
        audio: &AudioBuffer,
        opts: &VadOptions,
    ) -> Result<(VadResult, Vec<f32>), String> {
        let t0 = Instant::now();
        let samples = &audio.samples_16k;
        let total_duration_ms = audio.duration_ms;

        let session = self.ensure_loaded(paths)?;

        if samples.is_empty() {
            return Ok((
                VadResult {
                    speech_detected: false,
                    segments: Vec::new(),
                    total_duration_ms: 0.0,
                    speech_duration_ms: 0.0,
                    trimmed_wav_base64: None,
                    duration_ms: t0.elapsed().as_secs_f64() * 1000.0,
                    model_loaded: true,
                    process_rss_mb: None,
                },
                Vec::new(),
            ));
        }

        // Pad tail to a full 512-sample frame if needed so short clips run at least 1 frame.
        let mut padded = samples.clone();
        let rem = padded.len() % VAD_FRAME_SAMPLES;
        if rem != 0 {
            padded.resize(padded.len() + (VAD_FRAME_SAMPLES - rem), 0.0);
        }

        let mut state = Array3::<f32>::zeros((2, 1, 128));
        let mut context = [0.0f32; VAD_CONTEXT_SAMPLES];
        let mut frame_probs = Vec::with_capacity(padded.len() / VAD_FRAME_SAMPLES);
        let sr_arr = ndarray::arr0(VAD_SAMPLE_RATE);

        for chunk in padded.chunks_exact(VAD_FRAME_SAMPLES) {
            let mut input_vec = Vec::with_capacity(VAD_CONTEXT_SAMPLES + VAD_FRAME_SAMPLES);
            input_vec.extend_from_slice(&context);
            input_vec.extend_from_slice(chunk);
            context.copy_from_slice(&chunk[VAD_FRAME_SAMPLES - VAD_CONTEXT_SAMPLES..]);

            let input_arr = Array2::from_shape_vec((1, VAD_CONTEXT_SAMPLES + VAD_FRAME_SAMPLES), input_vec)
                .map_err(|e| format!("Silero VAD input tensor shape error: {e}"))?;

            let input_tensor = Tensor::from_array(input_arr)
                .map_err(|e| format!("Silero VAD input tensor creation failed: {e}"))?;
            let state_tensor = Tensor::from_array(state.clone())
                .map_err(|e| format!("Silero VAD state tensor creation failed: {e}"))?;
            let sr_tensor = Tensor::from_array(sr_arr.clone())
                .map_err(|e| format!("Silero VAD sr tensor creation failed: {e}"))?;

            let outputs = session
                .run(ort::inputs![
                    "input" => input_tensor,
                    "state" => state_tensor,
                    "sr" => sr_tensor,
                ])
                .map_err(|e| format!("Silero VAD inference failed: {e}"))?;

            let (_prob_shape, prob_data) = outputs[0]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("Failed to extract Silero VAD probability: {e}"))?;
            let prob = prob_data.first().copied().unwrap_or(0.0).clamp(0.0, 1.0);
            frame_probs.push(prob);

            let (_st_shape, st_data) = outputs[1]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("Failed to extract Silero VAD stateN: {e}"))?;
            state = Array3::from_shape_vec((2, 1, 128), st_data.to_vec())
                .map_err(|e| format!("Invalid Silero VAD stateN shape: {e}"))?;
        }

        let segments = extract_speech_segments(&frame_probs, total_duration_ms, opts);
        let speech_detected = !segments.is_empty();
        let speech_duration_ms: f64 = segments.iter().map(|s| (s.end_ms - s.start_ms).max(0.0)).sum();

        let trimmed_samples = if speech_detected {
            slice_segments(samples, &segments)
        } else {
            Vec::new()
        };

        let trimmed_wav_base64 = if speech_detected && opts.return_trimmed_wav && !trimmed_samples.is_empty() {
            let wav_bytes = encode_wav_pcm16(&trimmed_samples, 16_000)?;
            Some(base64::engine::general_purpose::STANDARD.encode(&wav_bytes))
        } else {
            None
        };

        let result = VadResult {
            speech_detected,
            segments,
            total_duration_ms,
            speech_duration_ms,
            trimmed_wav_base64,
            duration_ms: t0.elapsed().as_secs_f64() * 1000.0,
            model_loaded: true,
            process_rss_mb: None,
        };

        Ok((result, trimmed_samples))
    }
}

/// Converts per-frame (32 ms) Silero VAD probabilities into merged, padded speech segments.
pub fn extract_speech_segments(
    frame_probs: &[f32],
    total_duration_ms: f64,
    opts: &VadOptions,
) -> Vec<VadSegment> {
    if frame_probs.is_empty() {
        return Vec::new();
    }
    let frame_ms = (VAD_FRAME_SAMPLES as f64 / VAD_SAMPLE_RATE as f64) * 1000.0; // 32.0 ms
    let threshold = opts.threshold.clamp(0.05, 0.99);
    let neg_threshold = (threshold - 0.15).max(0.05);
    let min_silence_frames = ((opts.min_silence_ms / frame_ms).round().max(1.0)) as usize;

    let mut raw_segments: Vec<(usize, usize, f64)> = Vec::new();
    let mut in_speech = false;
    let mut seg_start = 0usize;
    let mut silence_count = 0usize;
    let mut prob_sum = 0.0f64;
    let mut prob_frames = 0usize;

    for (idx, &p) in frame_probs.iter().enumerate() {
        if !in_speech {
            if p >= threshold {
                in_speech = true;
                seg_start = idx;
                silence_count = 0;
                prob_sum = p as f64;
                prob_frames = 1;
            }
        } else if p >= neg_threshold {
            silence_count = 0;
            prob_sum += p as f64;
            prob_frames += 1;
        } else {
            silence_count += 1;
            if silence_count >= min_silence_frames {
                let seg_end = idx + 1 - silence_count;
                let avg_conf = if prob_frames > 0 {
                    (prob_sum / prob_frames as f64).clamp(0.0, 1.0)
                } else {
                    threshold as f64
                };
                raw_segments.push((seg_start, seg_end.max(seg_start + 1), avg_conf));
                in_speech = false;
                silence_count = 0;
                prob_sum = 0.0;
                prob_frames = 0;
            }
        }
    }

    if in_speech {
        let seg_end = frame_probs.len().saturating_sub(silence_count).max(seg_start + 1);
        let avg_conf = if prob_frames > 0 {
            (prob_sum / prob_frames as f64).clamp(0.0, 1.0)
        } else {
            threshold as f64
        };
        raw_segments.push((seg_start, seg_end, avg_conf));
    }

    // Apply min_speech_ms filter, pad_ms expansion, and merge overlapping padded intervals.
    let mut padded_segments: Vec<VadSegment> = Vec::new();
    for (s_idx, e_idx, conf) in raw_segments {
        let raw_start_ms = s_idx as f64 * frame_ms;
        let raw_end_ms = (e_idx as f64 * frame_ms).min(total_duration_ms);
        if (raw_end_ms - raw_start_ms) < opts.min_speech_ms {
            continue;
        }
        let start_ms = (raw_start_ms - opts.pad_ms).max(0.0);
        let end_ms = (raw_end_ms + opts.pad_ms).min(total_duration_ms);

        if let Some(prev) = padded_segments
            .last_mut()
            .filter(|prev| start_ms <= prev.end_ms)
        {
            prev.end_ms = prev.end_ms.max(end_ms);
            prev.confidence = ((prev.confidence + conf) * 0.5).clamp(0.0, 1.0);
            continue;
        }

        padded_segments.push(VadSegment {
            start_ms,
            end_ms,
            confidence: conf.clamp(0.0, 1.0),
        });
    }

    padded_segments
}

fn slice_segments(samples_16k: &[f32], segments: &[VadSegment]) -> Vec<f32> {
    let mut out = Vec::new();
    let total = samples_16k.len();
    for seg in segments {
        let s = ((seg.start_ms / 1000.0) * 16_000.0).floor().max(0.0) as usize;
        let e = ((seg.end_ms / 1000.0) * 16_000.0).ceil().max(0.0) as usize;
        let s = s.min(total);
        let e = e.min(total);
        if e > s {
            out.extend_from_slice(&samples_16k[s..e]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::capture::decode_audio_input;

    #[test]
    fn segment_extractor_merges_and_filters_short_blips() {
        // 3 frames blip (96ms < 150ms) -> ignored; 10 frames speech (320ms) -> kept.
        let mut probs = vec![0.02f32; 60];
        for p in &mut probs[2..5] {
            *p = 0.8;
        }
        for p in &mut probs[20..30] {
            *p = 0.9;
        }
        let segs = extract_speech_segments(&probs, 60.0 * 32.0, &VadOptions::default());
        assert_eq!(segs.len(), 1);
        assert!(segs[0].start_ms <= 20.0 * 32.0);
        assert!(segs[0].end_ms >= 30.0 * 32.0);
        assert!(segs[0].confidence > 0.85);
    }

    #[test]
    fn silero_vad_live_detects_speech_and_rejects_silence() {
        let paths = VoiceModelPaths::discover(None);
        if !paths.silero_vad_onnx.is_file() || paths.onnxruntime_dll.is_none() {
            return;
        }

        let mut vad = SileroVadEngine::new(paths.silero_vad_onnx.clone());
        assert!(!vad.is_loaded());

        // Pure silence (1.5s) -> speechDetected == false.
        let silence = AudioBuffer {
            samples_16k: vec![0.0f32; 24_000],
            sample_rate: 16_000,
            duration_ms: 1500.0,
        };
        let (sil_res, sil_trim) = vad
            .detect_speech(&paths, &silence, &VadOptions::default())
            .expect("VAD on silence");
        assert!(!sil_res.speech_detected);
        assert!(sil_res.segments.is_empty());
        assert!(sil_trim.is_empty());
        assert!(vad.is_loaded());

        // Real HV2A speech clip -> speechDetected == true with trimmed WAV.
        if let Some(clip) = paths.hv2a_audio_clip("audio/clean/hv2a-txt-0001__hi_in_swara__clean.wav")
        {
            let audio = decode_audio_input(Some(&clip.to_string_lossy()), None, None, None)
                .expect("decode HV2A wav");
            let (res, trimmed) = vad
                .detect_speech(&paths, &audio, &VadOptions::default())
                .expect("VAD on HV2A clip");
            assert!(res.speech_detected);
            assert!(!res.segments.is_empty());
            assert!(res.speech_duration_ms > 1_000.0);
            assert!(res.trimmed_wav_base64.is_some());
            assert!(!trimmed.is_empty());
        }

        // Unload drops session cleanly.
        assert!(vad.unload());
        assert!(!vad.is_loaded());
    }
}
