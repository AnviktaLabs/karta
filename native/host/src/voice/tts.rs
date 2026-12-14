//! On-demand Piper Hindi VITS ONNX TTS via `ort` (§2.5, §3).
//!
//! Lazily loads `hi_IN-pratham-medium.onnx` + `hi_IN-pratham-medium.onnx.json`,
//! phonemizes both Devanagari Hindi and Romanized Hinglish directly to Piper IPA
//! phoneme IDs in pure Rust (zero external `espeak-ng` DLL dependency!), synthesizes
//! real 22.05 kHz mono PCM16 WAV bytes, optionally plays audio via `cpal`, and drops
//! the ONNX `Session` cleanly on `unload()`.

use crate::voice::capture::{encode_wav_pcm16, play_audio_samples};
use crate::voice::{get_ort_environment, VoiceModelPaths};
use base64::Engine as _;
use ndarray::{Array1, Array2};
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

pub const TTS_BACKEND_NAME: &str = "piper-hi-pratham-onnx";

/// Matches `TtsSynthesisResultSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsSynthesisResult {
    pub wav_base64: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub duration_ms: f64,
    pub audio_duration_ms: f64,
    pub backend: String,
    pub model_loaded: bool,
    pub played: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_rss_mb: Option<f64>,
}

/// Request options for `voice.speak`.
#[derive(Debug, Clone)]
pub struct TtsSpeakRequest {
    pub text: String,
    pub play: bool,
    pub output_path: Option<String>,
    pub noise_scale: Option<f32>,
    pub length_scale: Option<f32>,
    pub noise_w: Option<f32>,
}

#[derive(Debug, Deserialize)]
struct PiperConfigJson {
    audio: PiperAudioConfig,
    #[serde(default)]
    inference: PiperInferenceConfig,
    phoneme_id_map: HashMap<String, Vec<i64>>,
}

#[derive(Debug, Deserialize)]
struct PiperAudioConfig {
    sample_rate: u32,
}

#[derive(Debug, Deserialize)]
struct PiperInferenceConfig {
    #[serde(default = "default_noise_scale")]
    noise_scale: f32,
    #[serde(default = "default_length_scale")]
    length_scale: f32,
    #[serde(default = "default_noise_w")]
    noise_w: f32,
}

impl Default for PiperInferenceConfig {
    fn default() -> Self {
        Self {
            noise_scale: default_noise_scale(),
            length_scale: default_length_scale(),
            noise_w: default_noise_w(),
        }
    }
}

fn default_noise_scale() -> f32 {
    0.667
}
fn default_length_scale() -> f32 {
    1.0
}
fn default_noise_w() -> f32 {
    0.8
}

struct LoadedPiper {
    session: Session,
    sample_rate: u32,
    default_noise_scale: f32,
    default_length_scale: f32,
    default_noise_w: f32,
    phoneme_id_map: HashMap<String, Vec<i64>>,
}

/// Lazily loaded Piper Hindi VITS ONNX engine.
pub struct PiperTtsEngine {
    model_path: PathBuf,
    config_path: PathBuf,
    loaded: Option<LoadedPiper>,
}

impl PiperTtsEngine {
    pub fn new(model_path: PathBuf, config_path: PathBuf) -> Self {
        Self {
            model_path,
            config_path,
            loaded: None,
        }
    }

    pub fn set_paths(&mut self, model_path: PathBuf, config_path: PathBuf) {
        if self.model_path != model_path || self.config_path != config_path {
            self.loaded = None;
            self.model_path = model_path;
            self.config_path = config_path;
        }
    }

    pub fn is_loaded(&self) -> bool {
        self.loaded.is_some()
    }

    pub fn unload(&mut self) -> bool {
        self.loaded.take().is_some()
    }

    fn ensure_loaded(&mut self, paths: &VoiceModelPaths, threads: usize) -> Result<&mut LoadedPiper, String> {
        if self.loaded.is_none() {
            if !self.model_path.is_file() {
                return Err(format!(
                    "Piper Hindi ONNX model not found at '{}'",
                    self.model_path.display()
                ));
            }
            if !self.config_path.is_file() {
                return Err(format!(
                    "Piper Hindi ONNX config not found at '{}'",
                    self.config_path.display()
                ));
            }

            let cfg_raw = std::fs::read_to_string(&self.config_path)
                .map_err(|e| format!("Failed to read Piper config JSON: {e}"))?;
            let cfg: PiperConfigJson = serde_json::from_str(&cfg_raw)
                .map_err(|e| format!("Invalid Piper config JSON: {e}"))?;

            let env = get_ort_environment(paths)?;
            let session = Session::builder(env)
                .map_err(|e| format!("Failed to create Piper TTS SessionBuilder: {e}"))?
                .with_optimization_level(GraphOptimizationLevel::Level3)
                .map_err(|e| format!("Failed to set Piper opt level: {e}"))?
                .with_intra_threads(threads.clamp(1, 4))
                .map_err(|e| format!("Failed to set Piper intra threads: {e}"))?
                .with_inter_threads(1)
                .map_err(|e| format!("Failed to set Piper inter threads: {e}"))?
                .commit_from_file(&self.model_path)
                .map_err(|e| {
                    format!(
                        "Failed to load Piper ONNX model '{}': {e}",
                        self.model_path.display()
                    )
                })?;

            self.loaded = Some(LoadedPiper {
                session,
                sample_rate: cfg.audio.sample_rate.max(16_000),
                default_noise_scale: cfg.inference.noise_scale,
                default_length_scale: cfg.inference.length_scale,
                default_noise_w: cfg.inference.noise_w,
                phoneme_id_map: cfg.phoneme_id_map,
            });
        }
        Ok(self.loaded.as_mut().expect("piper loaded above"))
    }

    /// Synthesizes Hindi/Hinglish speech to 16-bit PCM WAV using Piper VITS ONNX.
    pub fn speak(
        &mut self,
        paths: &VoiceModelPaths,
        req: &TtsSpeakRequest,
        threads: usize,
    ) -> Result<TtsSynthesisResult, String> {
        let t0 = Instant::now();
        let trimmed = req.text.trim();
        if trimmed.is_empty() {
            return Err("voice.speak requires non-empty text".to_string());
        }

        let piper = self.ensure_loaded(paths, threads)?;
        let ipa = text_to_hindi_ipa(trimmed);
        let phoneme_ids = encode_piper_phoneme_ids(&ipa, &piper.phoneme_id_map);

        let seq_len = phoneme_ids.len();
        let input_arr = Array2::from_shape_vec((1, seq_len), phoneme_ids)
            .map_err(|e| format!("Piper input shape error: {e}"))?;
        let lengths_arr = Array1::from_vec(vec![seq_len as i64]);
        let scales_arr = Array1::from_vec(vec![
            req.noise_scale.unwrap_or(piper.default_noise_scale),
            req.length_scale.unwrap_or(piper.default_length_scale),
            req.noise_w.unwrap_or(piper.default_noise_w),
        ]);

        let input_tensor = Tensor::from_array(input_arr)
            .map_err(|e| format!("Piper input tensor error: {e}"))?;
        let len_tensor = Tensor::from_array(lengths_arr)
            .map_err(|e| format!("Piper input_lengths tensor error: {e}"))?;
        let scales_tensor = Tensor::from_array(scales_arr)
            .map_err(|e| format!("Piper scales tensor error: {e}"))?;

        let outputs = piper
            .session
            .run(ort::inputs![
                "input" => input_tensor,
                "input_lengths" => len_tensor,
                "scales" => scales_tensor,
            ])
            .map_err(|e| format!("Piper VITS ONNX inference failed: {e}"))?;

        let (_out_shape, raw_samples) = outputs[0]
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed to extract Piper audio output tensor: {e}"))?;

        if raw_samples.is_empty() {
            return Err("Piper VITS ONNX produced 0 audio samples".to_string());
        }

        // Normalize gently only if waveform peaks above 0.98 to avoid clipping.
        let peak = raw_samples
            .iter()
            .fold(0.0f32, |m, &s| if s.is_finite() { m.max(s.abs()) } else { m });
        let gain = if peak > 0.98 { 0.95 / peak } else { 1.0 };
        let samples: Vec<f32> = raw_samples
            .iter()
            .map(|&s| if s.is_finite() { (s * gain).clamp(-1.0, 1.0) } else { 0.0 })
            .collect();

        let sample_rate = piper.sample_rate;
        let audio_duration_ms = (samples.len() as f64 / sample_rate as f64) * 1000.0;
        let wav_bytes = encode_wav_pcm16(&samples, sample_rate)?;

        if let Some(ref out_path_str) = req.output_path {
            let p = Path::new(out_path_str);
            if let Some(parent) = p.parent().filter(|d| !d.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create TTS output dir: {e}"))?;
            }
            std::fs::write(p, &wav_bytes)
                .map_err(|e| format!("Failed to write TTS WAV to '{out_path_str}': {e}"))?;
        }

        let mut played = false;
        if req.play {
            play_audio_samples(&samples, sample_rate)?;
            played = true;
        }

        let wav_base64 = base64::engine::general_purpose::STANDARD.encode(&wav_bytes);
        let duration_ms = t0.elapsed().as_secs_f64() * 1000.0;

        Ok(TtsSynthesisResult {
            wav_base64,
            sample_rate,
            channels: 1,
            duration_ms,
            audio_duration_ms,
            backend: TTS_BACKEND_NAME.to_string(),
            model_loaded: true,
            played,
            process_rss_mb: None,
        })
    }
}

/// Encodes an IPA string into Piper VITS IDs: `[BOS=1, PAD=0, id1, 0, id2, 0, ..., EOS=2]`.
pub fn encode_piper_phoneme_ids(ipa: &str, id_map: &HashMap<String, Vec<i64>>) -> Vec<i64> {
    let bos = id_map.get("^").and_then(|v| v.first().copied()).unwrap_or(1);
    let eos = id_map.get("$").and_then(|v| v.first().copied()).unwrap_or(2);
    let pad = id_map.get("_").and_then(|v| v.first().copied()).unwrap_or(0);
    let space = id_map.get(" ").and_then(|v| v.first().copied()).unwrap_or(3);

    let mut ids = Vec::with_capacity(ipa.chars().count() * 2 + 4);
    ids.push(bos);
    ids.push(pad);

    let mut last_was_space = false;
    for ch in ipa.chars() {
        let key = ch.to_string();
        if let Some(mapped) = id_map.get(&key) {
            if ch == ' ' {
                if last_was_space {
                    continue;
                }
                last_was_space = true;
            } else {
                last_was_space = false;
            }
            for &id in mapped {
                ids.push(id);
                ids.push(pad);
            }
        } else if ch.is_whitespace() && !last_was_space {
            ids.push(space);
            ids.push(pad);
            last_was_space = true;
        }
    }

    // Guarantee at least one phoneme between BOS and EOS so VITS never receives an empty utterance.
    if ids.len() <= 2 {
        let schwa = id_map.get("ə").and_then(|v| v.first().copied()).unwrap_or(59);
        ids.push(schwa);
        ids.push(pad);
    }

    ids.push(eos);
    ids
}

/// Converts Devanagari Hindi and Romanized Hinglish text into IPA symbols present in
/// Piper's `hi_IN-pratham-medium` vocabulary (pure Rust, zero `espeak-ng` DLL required).
pub fn text_to_hindi_ipa(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for (idx, raw_word) in input.split_whitespace().enumerate() {
        if idx > 0 {
            out.push(' ');
        }
        // Preserve leading/trailing punctuation pauses.
        let mut word = raw_word;
        let trailing_punct = word
            .chars()
            .last()
            .filter(|c| matches!(c, '.' | ',' | '!' | '?' | '।' | ';' | ':'))
            .map(|last| {
                word = &word[..word.len() - last.len_utf8()];
                if last == '।' { '.' } else { last }
            });

        if word.chars().any(|c| ('\u{0900}'..='\u{097F}').contains(&c)) {
            devanagari_word_to_ipa(word, &mut out);
        } else {
            hinglish_word_to_ipa(word, &mut out);
        }

        if let Some(p) = trailing_punct {
            out.push(p);
        }
    }
    out.trim().to_string()
}

fn devanagari_consonant_ipa(c: char, nukta: bool) -> Option<&'static str> {
    if nukta {
        return match c {
            'क' => Some("q"),
            'ख' => Some("x"),
            'ग' => Some("ɣ"),
            'ज' => Some("z"),
            'ड' => Some("ɽ"),
            'ढ' => Some("ɽʰ"),
            'फ' => Some("f"),
            _ => devanagari_consonant_ipa(c, false),
        };
    }
    match c {
        'क' => Some("k"),
        'ख' => Some("kʰ"),
        'ग' => Some("ɡ"),
        'घ' => Some("ɡʰ"),
        'ङ' => Some("ŋ"),
        'च' => Some("tʃ"),
        'छ' => Some("tʃʰ"),
        'ज' => Some("dʒ"),
        'झ' => Some("dʒʰ"),
        'ञ' => Some("ɲ"),
        'ट' => Some("ʈ"),
        'ठ' => Some("ʈʰ"),
        'ड' => Some("ɖ"),
        'ढ' => Some("ɖʰ"),
        'ण' => Some("ɳ"),
        'त' => Some("t̪"),
        'थ' => Some("t̪ʰ"),
        'द' => Some("d̪"),
        'ध' => Some("d̪ʰ"),
        'न' | 'ऩ' => Some("n"),
        'प' => Some("p"),
        'फ' => Some("pʰ"),
        'ब' => Some("b"),
        'भ' => Some("bʰ"),
        'म' => Some("m"),
        'य' => Some("j"),
        'र' | 'ऱ' => Some("ɾ"),
        'ल' | 'ळ' | 'ऴ' => Some("l"),
        'व' => Some("ʋ"),
        'श' => Some("ʃ"),
        'ष' => Some("ʂ"),
        'स' => Some("s"),
        'ह' => Some("ɦ"),
        '\u{0958}' => Some("q"),
        '\u{0959}' => Some("x"),
        '\u{095A}' => Some("ɣ"),
        '\u{095B}' => Some("z"),
        '\u{095C}' => Some("ɽ"),
        '\u{095D}' => Some("ɽʰ"),
        '\u{095E}' => Some("f"),
        _ => None,
    }
}

fn devanagari_independent_vowel_ipa(c: char) -> Option<&'static str> {
    match c {
        'अ' => Some("ə"),
        'आ' => Some("aː"),
        'इ' => Some("ɪ"),
        'ई' => Some("iː"),
        'उ' => Some("ʊ"),
        'ऊ' => Some("uː"),
        'ऋ' => Some("ɾɪ"),
        'ए' | 'ऍ' => Some("eː"),
        'ऐ' => Some("ɛː"),
        'ओ' | 'ऑ' => Some("oː"),
        'औ' => Some("ɔː"),
        _ => None,
    }
}

fn devanagari_matra_ipa(c: char) -> Option<&'static str> {
    match c {
        'ा' => Some("aː"),
        'ि' => Some("ɪ"),
        'ी' => Some("iː"),
        'ु' => Some("ʊ"),
        'ू' => Some("uː"),
        'ृ' => Some("ɾɪ"),
        'े' | 'ॅ' => Some("eː"),
        'ै' => Some("ɛː"),
        'ो' | 'ॉ' => Some("oː"),
        'ौ' => Some("ɔː"),
        _ => None,
    }
}

fn devanagari_word_to_ipa(word: &str, out: &mut String) {
    let chars: Vec<char> = word.chars().collect();
    let len = chars.len();
    let mut i = 0usize;

    while i < len {
        let c = chars[i];
        // Devanagari digits -> spoken Hindi digit IPA
        if let Some(d) = match c {
            '०' => Some("0"),
            '१' => Some("1"),
            '२' => Some("2"),
            '३' => Some("3"),
            '४' => Some("4"),
            '५' => Some("5"),
            '६' => Some("6"),
            '७' => Some("7"),
            '८' => Some("8"),
            '९' => Some("9"),
            _ => None,
        } {
            digit_to_hindi_ipa(d, out);
            i += 1;
            continue;
        }

        if let Some(v) = devanagari_independent_vowel_ipa(c) {
            out.push_str(v);
            i += 1;
            continue;
        }

        let has_nukta = i + 1 < len && chars[i + 1] == '\u{093C}';
        if let Some(cons) = devanagari_consonant_ipa(c, has_nukta) {
            out.push_str(cons);
            i += if has_nukta { 2 } else { 1 };

            if i < len && chars[i] == '\u{094D}' {
                // Virama (halant): suppress inherent schwa.
                i += 1;
            } else if i < len {
                if let Some(matra) = devanagari_matra_ipa(chars[i]) {
                    out.push_str(matra);
                    i += 1;
                } else {
                    // Inherent schwa (unless at word end — standard Hindi schwa deletion).
                    out.push('ə');
                }
            }
            continue;
        }

        match c {
            'ं' => out.push('n'),
            'ँ' => out.push('̃'),
            'ः' => out.push('ɦ'),
            ' ' => out.push(' '),
            other if other.is_ascii_alphanumeric() => {
                hinglish_word_to_ipa(&other.to_string(), out);
            }
            _ => {}
        }
        i += 1;
    }
}

fn digit_to_hindi_ipa(d: &str, out: &mut String) {
    let spoken = match d {
        "0" => "ʃuːnjə",
        "1" => "eːk",
        "2" => "d̪oː",
        "3" => "t̪iːn",
        "4" => "tʃaːɾ",
        "5" => "paːntʃ",
        "6" => "tʃʰɛ",
        "7" => "saːt̪",
        "8" => "aːʈʰ",
        "9" => "nɔː",
        _ => "",
    };
    if !spoken.is_empty() {
        out.push_str(spoken);
    }
}

fn hinglish_word_to_ipa(word: &str, out: &mut String) {
    let lower = word.to_ascii_lowercase();
    if lower.is_empty() {
        return;
    }

    // High-frequency Hinglish & Karta UI lexical overrides for crisp pronunciation.
    let lexicon = match lower.as_str() {
        "haan" | "han" | "haa" => Some("ɦaː̃"),
        "nahi" | "nahin" => Some("nəɦiː̃"),
        "ruko" => Some("ɾʊkoː"),
        "stop" => Some("sʈɔp"),
        "ok" | "okay" | "theek" | "thik" => Some("ʈʰiːk"),
        "hai" => Some("ɦɛː"),
        "hain" => Some("ɦɛː̃"),
        "kiya" => Some("kɪjaː"),
        "kar" => Some("kəɾ"),
        "karo" => Some("kəɾoː"),
        "karein" => Some("kəɾeː̃"),
        "train" => Some("ʈɾeːn"),
        "trains" => Some("ʈɾeːnz"),
        "ticket" => Some("ʈɪkəʈ"),
        "delhi" => Some("d̪ɪlliː"),
        "jaipur" => Some("dʒɛːpʊɾ"),
        "kal" => Some("kəl"),
        "subah" => Some("sʊbəɦ"),
        "book" => Some("bʊk"),
        "confirm" => Some("kənfəɾm"),
        "captcha" => Some("kæptʃaː"),
        "otp" => Some("oː ʈiː piː"),
        "gstin" => Some("dʒiː ɛs ʈiː aːiː ɛn"),
        "irctc" => Some("aːiː aːɾ siː ʈiː siː"),
        "digilocker" => Some("dɪdʒiː lɔkəɾ"),
        "karta" => Some("kəɾt̪aː"),
        "pc" => Some("piː siː"),
        "locked" => Some("lɔkɖ"),
        "unlock" => Some("ənlɔk"),
        "complete" => Some("kəmpliːʈ"),
        "done" => Some("ɖən"),
        "search" => Some("səɾtʃ"),
        "open" => Some("oːpən"),
        "file" => Some("faːɪl"),
        "email" => Some("iːmeːl"),
        "telegram" => Some("ʈeːlɪɡɾaːm"),
        _ => None,
    };
    if let Some(ipa) = lexicon {
        out.push_str(ipa);
        return;
    }

    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let rest = &lower[i..];
        if rest.starts_with("chh") {
            out.push_str("tʃʰ");
            i += 3;
        } else if rest.starts_with("sh") {
            out.push('ʃ');
            i += 2;
        } else if rest.starts_with("ch") {
            out.push_str("tʃ");
            i += 2;
        } else if rest.starts_with("kh") {
            out.push_str("kʰ");
            i += 2;
        } else if rest.starts_with("gh") {
            out.push_str("ɡʰ");
            i += 2;
        } else if rest.starts_with("jh") {
            out.push_str("dʒʰ");
            i += 2;
        } else if rest.starts_with("th") {
            out.push_str("t̪ʰ");
            i += 2;
        } else if rest.starts_with("dh") {
            out.push_str("d̪ʰ");
            i += 2;
        } else if rest.starts_with("ph") {
            out.push_str("pʰ");
            i += 2;
        } else if rest.starts_with("bh") {
            out.push_str("bʰ");
            i += 2;
        } else if rest.starts_with("ng") {
            out.push('ŋ');
            i += 2;
        } else if rest.starts_with("aa") {
            out.push_str("aː");
            i += 2;
        } else if rest.starts_with("ee") {
            out.push_str("iː");
            i += 2;
        } else if rest.starts_with("oo") {
            out.push_str("uː");
            i += 2;
        } else if rest.starts_with("ai") {
            out.push_str("ɛː");
            i += 2;
        } else if rest.starts_with("au") {
            out.push_str("ɔː");
            i += 2;
        } else {
            let b = bytes[i] as char;
            match b {
                'a' => out.push('ə'),
                'e' => out.push_str("eː"),
                'i' => out.push('ɪ'),
                'o' => out.push_str("oː"),
                'u' => out.push('ʊ'),
                'b' => out.push('b'),
                'c' => out.push('k'),
                'd' => out.push_str("d̪"),
                'f' => out.push('f'),
                'g' => out.push('ɡ'),
                'h' => out.push('ɦ'),
                'j' => out.push_str("dʒ"),
                'k' => out.push('k'),
                'l' => out.push('l'),
                'm' => out.push('m'),
                'n' => out.push('n'),
                'p' => out.push('p'),
                'q' => out.push('q'),
                'r' => out.push('ɾ'),
                's' => out.push('s'),
                't' => out.push_str("t̪"),
                'v' | 'w' => out.push('ʋ'),
                'x' => out.push_str("ks"),
                'y' => out.push('j'),
                'z' => out.push('z'),
                '0'..='9' => {
                    digit_to_hindi_ipa(&b.to_string(), out);
                    if i + 1 < bytes.len() && bytes[i + 1].is_ascii_digit() {
                        out.push(' ');
                    }
                }
                _ => {}
            }
            i += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::capture::decode_wav_bytes_to_16k;

    #[test]
    fn phonemizer_maps_devanagari_and_hinglish_to_valid_ipa() {
        let ipa_hi = text_to_hindi_ipa("नमस्ते कर्ता, काम हो गया।");
        assert!(!ipa_hi.is_empty());
        assert!(ipa_hi.contains('n') && ipa_hi.contains('k'));

        let ipa_hinglish = text_to_hindi_ipa("3 trains mili, Shatabdi book karun?");
        assert!(!ipa_hinglish.is_empty());
        assert!(ipa_hinglish.contains("ʈɾeːnz"));
    }

    #[test]
    fn piper_hindi_onnx_live_synthesizes_valid_wav_and_unloads() {
        let paths = VoiceModelPaths::discover(None);
        if !paths.piper_onnx.is_file()
            || !paths.piper_json.is_file()
            || paths.onnxruntime_dll.is_none()
        {
            return;
        }

        let mut tts = PiperTtsEngine::new(paths.piper_onnx.clone(), paths.piper_json.clone());
        assert!(!tts.is_loaded());

        let res = tts
            .speak(
                &paths,
                &TtsSpeakRequest {
                    text: "Teen trains mili. Shatabdi subah 6 baje hai.".to_string(),
                    play: false,
                    output_path: None,
                    noise_scale: None,
                    length_scale: None,
                    noise_w: None,
                },
                2,
            )
            .expect("Piper ONNX synthesis");

        assert!(tts.is_loaded());
        assert_eq!(res.backend, TTS_BACKEND_NAME);
        assert_eq!(res.sample_rate, 22_050);
        assert_eq!(res.channels, 1);
        assert!(!res.played);
        assert!(res.audio_duration_ms > 500.0);

        let wav_bytes = base64::engine::general_purpose::STANDARD
            .decode(&res.wav_base64)
            .expect("valid base64 wav");
        assert_eq!(&wav_bytes[..4], b"RIFF");
        let decoded = decode_wav_bytes_to_16k(&wav_bytes).expect("valid wav");
        let max_abs = decoded
            .samples_16k
            .iter()
            .fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(max_abs > 0.05, "synthesized waveform should be audible, max_abs={max_abs}");

        assert!(tts.unload());
        assert!(!tts.is_loaded());
    }
}
