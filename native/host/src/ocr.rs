//! Local Windows OCR (`Windows.Media.Ocr`), Hindi language pack check, §5.1 CAPTCHA refusal,
//! and §5.2 active vault secret redaction.
//!
//! Safety invariants:
//! - Checks whether `hi-IN` (`Language.Basic~~~hi-IN`) is installed via WinRT
//!   `OcrEngine::AvailableRecognizerLanguages()` + `OcrEngine::IsLanguageSupported(Language("hi-IN"))`,
//!   returning an explicit English-only fallback notice + PowerShell install command if absent (§3).
//! - Refuses CAPTCHA regions BOTH pre-OCR (`isCaptchaRegion == true` or CAPTCHA `regionLabel`)
//!   AND post-OCR (recognized CAPTCHA/anti-bot phrases), returning empty text & lines (§5.1).
//! - Redacts EVERY recognized word, line, and joined text against the host's active vault
//!   `RedactionRegistry`, including multi-word split secrets so zero secret bytes can leak (§5.2).

use crate::capture::{capture_screenshot, BoundingBox, CaptureRequest, RedactionRegistry};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::io::Cursor;
use std::path::Path;
use std::time::Instant;

pub const RPC_ERR_OCR_FAILED: i32 = -32040;
pub const HINDI_OCR_REQUIRED_CAPABILITY: &str = "Language.Basic~~~hi-IN";
pub const HINDI_OCR_INSTALL_COMMAND: &str =
    "Add-WindowsCapability -Online -Name Language.Basic~~~hi-IN";

const CAPTCHA_LABEL_CUES: &[&str] = &[
    "captcha",
    "recaptcha",
    "hcaptcha",
    "turnstile",
    "verify you are human",
    "i am not a robot",
    "i'm not a robot",
    "anti-bot",
    "antibot",
    "bot check",
    "human verification",
];

const CAPTCHA_TEXT_CUES: &[&str] = &[
    "verify you are human",
    "i am not a robot",
    "i'm not a robot",
    "im not a robot",
    "recaptcha",
    "hcaptcha",
    "cloudflare turnstile",
    "enter the captcha",
    "enter captcha",
    "type the captcha",
    "captcha verification",
    "captcha code",
    "security captcha",
    "complete the captcha",
    "solve the captcha",
    "not a robot",
];

/// Matches `OcrLanguagePackStatusSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OcrLanguagePackStatus {
    pub hindi_installed: bool,
    pub installed_languages: Vec<String>,
    pub active_language: String,
    pub required_capability: String,
    pub install_command: String,
    pub notice: String,
}

/// Matches `OcrWordSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OcrWord {
    pub text: String,
    pub bounds: BoundingBox,
}

/// Matches `OcrLineSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OcrLine {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<BoundingBox>,
    pub words: Vec<OcrWord>,
}

/// Matches `OcrResultSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrResult {
    pub language: String,
    pub hindi_used: bool,
    pub text: String,
    pub lines: Vec<OcrLine>,
    pub redacted_count: usize,
    pub captcha_refused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    pub duration_ms: f64,
}

/// Request options for `ocr.recognize`.
#[derive(Debug, Clone, Default)]
pub struct OcrRecognizeRequest {
    pub png_base64: Option<String>,
    pub png_path: Option<String>,
    pub hwnd: Option<isize>,
    pub desktop: bool,
    pub language: Option<String>,
    pub region: Option<BoundingBox>,
    pub is_captcha_region: bool,
    pub region_label: Option<String>,
}

impl OcrRecognizeRequest {
    /// Returns true if this call needs live interactive desktop/window screenshot capture.
    pub fn requires_live_desktop_capture(&self) -> bool {
        self.png_base64
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
            && self
                .png_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_none()
    }
}

/// Returns true if a caller-supplied region label indicates a CAPTCHA / anti-bot widget.
pub fn label_indicates_captcha(label: Option<&str>) -> bool {
    let Some(raw) = label else {
        return false;
    };
    let lower = raw.to_ascii_lowercase();
    CAPTCHA_LABEL_CUES.iter().any(|cue| lower.contains(cue))
}

/// Returns true if OCR-extracted text contains anti-bot / CAPTCHA challenge cues (§5.1).
pub fn text_indicates_captcha(text: &str) -> bool {
    if text.trim().is_empty() {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    CAPTCHA_TEXT_CUES.iter().any(|cue| lower.contains(cue))
}

/// Checks Windows `Windows.Media.Ocr` installed recognizer languages and Hindi (`hi-IN`) pack status.
pub fn check_language_pack() -> OcrLanguagePackStatus {
    #[cfg(windows)]
    {
        check_language_pack_windows()
    }

    #[cfg(not(windows))]
    {
        OcrLanguagePackStatus {
            hindi_installed: false,
            installed_languages: Vec::new(),
            active_language: "en-US".to_string(),
            required_capability: HINDI_OCR_REQUIRED_CAPABILITY.to_string(),
            install_command: HINDI_OCR_INSTALL_COMMAND.to_string(),
            notice: format!(
                "Windows.Media.Ocr is only available on Windows. Install Hindi pack with: {HINDI_OCR_INSTALL_COMMAND}"
            ),
        }
    }
}

#[cfg(windows)]
fn enumerate_recognizer_languages() -> Vec<String> {
    use windows::Media::Ocr::OcrEngine;

    let Ok(langs) = OcrEngine::AvailableRecognizerLanguages() else {
        return Vec::new();
    };
    let Ok(size) = langs.Size() else {
        return Vec::new();
    };
    let mut installed_languages = Vec::new();
    for i in 0..size {
        let Ok(lang) = langs.GetAt(i) else { continue };
        let Ok(tag) = lang.LanguageTag() else { continue };
        let s = tag.to_string();
        if !s.is_empty() && !installed_languages.contains(&s) {
            installed_languages.push(s);
        }
    }
    installed_languages
}

#[cfg(windows)]
fn check_language_pack_windows() -> OcrLanguagePackStatus {
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Media::Ocr::OcrEngine;

    let installed_languages = enumerate_recognizer_languages();

    let hi_supported_api = Language::CreateLanguage(&HSTRING::from("hi-IN"))
        .ok()
        .and_then(|lang| OcrEngine::IsLanguageSupported(&lang).ok())
        .unwrap_or(false);

    let hi_in_list = installed_languages
        .iter()
        .any(|l| l.eq_ignore_ascii_case("hi-in") || l.eq_ignore_ascii_case("hi"));

    let hindi_installed = hi_supported_api || hi_in_list;

    let active_language = if hindi_installed {
        installed_languages
            .iter()
            .find(|l| l.eq_ignore_ascii_case("hi-in") || l.eq_ignore_ascii_case("hi"))
            .cloned()
            .unwrap_or_else(|| "hi-IN".to_string())
    } else {
        installed_languages
            .iter()
            .find(|l| l.to_ascii_lowercase().starts_with("en"))
            .or_else(|| installed_languages.first())
            .cloned()
            .unwrap_or_else(|| "en-US".to_string())
    };

    let notice = if hindi_installed {
        format!(
            "Hindi OCR language pack ({active_language}) is installed and available for Windows.Media.Ocr."
        )
    } else {
        format!(
            "Hindi OCR language pack (hi-IN) is not installed; OCR is running in English-only fallback ({active_language}). Install with: {HINDI_OCR_INSTALL_COMMAND}"
        )
    };

    OcrLanguagePackStatus {
        hindi_installed,
        installed_languages,
        active_language,
        required_capability: HINDI_OCR_REQUIRED_CAPABILITY.to_string(),
        install_command: HINDI_OCR_INSTALL_COMMAND.to_string(),
        notice,
    }
}

/// Runs local `Windows.Media.Ocr` on caller-supplied PNG bytes/path or live window/desktop
/// capture, enforcing §5.1 CAPTCHA refusal and §5.2 vault secret redaction.
pub fn recognize(
    req: &OcrRecognizeRequest,
    redaction: &RedactionRegistry,
) -> Result<OcrResult, String> {
    let t0 = Instant::now();
    let pack = check_language_pack();

    // §5.1 Pre-OCR CAPTCHA refusal: never send CAPTCHA regions to OCR.
    if req.is_captcha_region || label_indicates_captcha(req.region_label.as_deref()) {
        return Ok(OcrResult {
            language: pack.active_language,
            hindi_used: false,
            text: String::new(),
            lines: Vec::new(),
            redacted_count: 0,
            captcha_refused: true,
            notice: Some(
                "CAPTCHA region refused per Karta safety policy (§5.1) — handover to user required."
                    .to_string(),
            ),
            duration_ms: t0.elapsed().as_secs_f64() * 1000.0,
        });
    }

    let png_bytes = resolve_png_bytes(req, redaction)?;

    #[cfg(windows)]
    {
        let (used_lang, hindi_used, raw_lines) =
            recognize_png_windows(&png_bytes, req.language.as_deref(), req.region, &pack)?;

        let result = postprocess_ocr_lines(
            used_lang,
            hindi_used,
            raw_lines,
            &pack,
            redaction,
            t0.elapsed().as_secs_f64() * 1000.0,
        );
        Ok(result)
    }

    #[cfg(not(windows))]
    {
        let _ = png_bytes;
        Err("Windows.Media.Ocr is only supported on Windows".to_string())
    }
}

/// Applies §5.1 post-OCR CAPTCHA refusal and §5.2 active vault secret redaction to recognized lines.
pub fn postprocess_ocr_lines(
    language: String,
    hindi_used: bool,
    raw_lines: Vec<OcrLine>,
    pack: &OcrLanguagePackStatus,
    redaction: &RedactionRegistry,
    duration_ms: f64,
) -> OcrResult {
    let raw_full_text = raw_lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");

    // §5.1 Post-OCR CAPTCHA check: if anti-bot challenge cues appear, discard ALL text & lines.
    if text_indicates_captcha(&raw_full_text) {
        return OcrResult {
            language,
            hindi_used,
            text: String::new(),
            lines: Vec::new(),
            redacted_count: 0,
            captcha_refused: true,
            notice: Some(
                "CAPTCHA content detected and refused per Karta safety policy (§5.1) — handover to user required."
                    .to_string(),
            ),
            duration_ms,
        };
    }

    // §5.2 Vault redaction over full text, every line, and every word (fail-closed for split secrets).
    let (redacted_full, full_count) = redaction.redact_text(&raw_full_text);

    let mut redacted_lines = Vec::with_capacity(raw_lines.len());
    let mut line_total_count = 0usize;

    for line in raw_lines {
        let (redacted_line_text, line_count) = redaction.redact_text(&line.text);
        line_total_count += line_count;

        let mut word_count_sum = 0usize;
        let mut redacted_words = Vec::with_capacity(line.words.len());
        for w in &line.words {
            let (rw, wc) = redaction.redact_text(&w.text);
            word_count_sum += wc;
            redacted_words.push(OcrWord {
                text: rw,
                bounds: w.bounds,
            });
        }

        // If a secret spanned multiple OCR words on this line (e.g., whitespace/punctuation split),
        // rebuild word tokens from the redacted line text so ZERO raw secret fragments survive!
        if line_count > word_count_sum {
            let fallback_bounds = line.bounds.unwrap_or_else(|| BoundingBox::new(0, 0, 1, 1));
            redacted_words = redacted_line_text
                .split_whitespace()
                .map(|tok| OcrWord {
                    text: tok.to_string(),
                    bounds: fallback_bounds,
                })
                .collect();
        }

        redacted_lines.push(OcrLine {
            text: redacted_line_text,
            bounds: line.bounds,
            words: redacted_words,
        });
    }

    let redacted_count = full_count.max(line_total_count);
    let notice = if !pack.hindi_installed {
        Some(pack.notice.clone())
    } else {
        None
    };

    OcrResult {
        language,
        hindi_used,
        text: redacted_full,
        lines: redacted_lines,
        redacted_count,
        captcha_refused: false,
        notice,
        duration_ms,
    }
}

fn resolve_png_bytes(
    req: &OcrRecognizeRequest,
    redaction: &RedactionRegistry,
) -> Result<Vec<u8>, String> {
    if let Some(b64) = req.png_base64.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("Invalid pngBase64: {e}"));
    }

    if let Some(path_str) = req.png_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(path_str);
        return std::fs::read(p)
            .map_err(|e| format!("Failed to read PNG file '{}': {e}", p.display()));
    }

    let shot = capture_screenshot(
        &CaptureRequest {
            hwnd: req.hwnd,
            desktop: req.desktop,
            extra_redact_boxes: Vec::new(),
            coordinate_space_screen: false,
            output_path: None,
            include_base64: true,
        },
        redaction,
    )?;

    base64::engine::general_purpose::STANDARD
        .decode(&shot.png_base64)
        .map_err(|e| format!("Failed to decode captured screenshot PNG: {e}"))
}

fn decode_png_to_bgra8(png_bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let mut decoder = png::Decoder::new(Cursor::new(png_bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("Failed to read PNG header for OCR: {e}"))?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("Failed to decode PNG frame for OCR: {e}"))?;

    let w = info.width;
    let h = info.height;
    if w == 0 || h == 0 {
        return Err(format!("Invalid PNG dimensions ({w}x{h}) for OCR"));
    }
    let pixel_count = (w as usize)
        .checked_mul(h as usize)
        .ok_or_else(|| "PNG pixel dimensions overflow".to_string())?;
    let src = &buf[..info.buffer_size()];

    let mut bgra = Vec::with_capacity(pixel_count * 4);
    match info.color_type {
        png::ColorType::Rgba => {
            for px in src[..pixel_count * 4].chunks_exact(4) {
                bgra.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
            }
        }
        png::ColorType::Rgb => {
            for px in src[..pixel_count * 3].chunks_exact(3) {
                bgra.extend_from_slice(&[px[2], px[1], px[0], 255]);
            }
        }
        png::ColorType::Grayscale => {
            for &g in &src[..pixel_count] {
                bgra.extend_from_slice(&[g, g, g, 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for px in src[..pixel_count * 2].chunks_exact(2) {
                bgra.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
            }
        }
        other => {
            return Err(format!("Unsupported PNG color type for OCR: {other:?}"));
        }
    }

    Ok((w, h, bgra))
}

#[cfg(windows)]
fn crop_bgra_region(
    full_w: u32,
    full_h: u32,
    full_bgra: Vec<u8>,
    region: Option<BoundingBox>,
) -> Result<(u32, u32, Vec<u8>, i32, i32), String> {
    let Some(crop) = region else {
        return Ok((full_w, full_h, full_bgra, 0, 0));
    };
    let x0 = crop.x.max(0) as u32;
    let y0 = crop.y.max(0) as u32;
    if x0 >= full_w || y0 >= full_h || crop.width == 0 || crop.height == 0 {
        return Err(format!(
            "OCR crop region ({}, {}, {}x{}) is outside image bounds ({full_w}x{full_h})",
            crop.x, crop.y, crop.width, crop.height
        ));
    }
    let cw = crop.width.min(full_w - x0);
    let ch = crop.height.min(full_h - y0);
    let mut cropped = Vec::with_capacity((cw as usize) * (ch as usize) * 4);
    for row in y0..(y0 + ch) {
        let start = ((row as usize) * (full_w as usize) + (x0 as usize)) * 4;
        let end = start + (cw as usize) * 4;
        cropped.extend_from_slice(&full_bgra[start..end]);
    }
    Ok((cw, ch, cropped, x0 as i32, y0 as i32))
}

#[cfg(windows)]
fn select_ocr_engine(
    requested_language: Option<&str>,
    pack: &OcrLanguagePackStatus,
) -> Result<(windows::Media::Ocr::OcrEngine, String), String> {
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Media::Ocr::OcrEngine;

    // Candidate order: explicit request -> activeLanguage (hi-IN if installed) -> fallback.
    let mut candidate_tags: Vec<String> = Vec::new();
    if let Some(req_lang) = requested_language.map(str::trim).filter(|s| !s.is_empty()) {
        candidate_tags.push(req_lang.to_string());
    }
    if !candidate_tags
        .iter()
        .any(|t| t.eq_ignore_ascii_case(&pack.active_language))
    {
        candidate_tags.push(pack.active_language.clone());
    }
    for inst in &pack.installed_languages {
        if !candidate_tags.iter().any(|t| t.eq_ignore_ascii_case(inst)) {
            candidate_tags.push(inst.clone());
        }
    }

    for tag in candidate_tags {
        let Ok(lang) = Language::CreateLanguage(&HSTRING::from(&tag)) else {
            continue;
        };
        if !OcrEngine::IsLanguageSupported(&lang).unwrap_or(false) {
            continue;
        }
        let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) else {
            continue;
        };
        let resolved_tag = engine
            .RecognizerLanguage()
            .ok()
            .and_then(|l| l.LanguageTag().ok())
            .map(|s| s.to_string())
            .unwrap_or(tag);
        return Ok((engine, resolved_tag));
    }

    let eng = OcrEngine::TryCreateFromUserProfileLanguages().map_err(|e| {
        format!("No Windows.Media.Ocr recognizer engine is available on this system: {e}")
    })?;
    let tag = eng
        .RecognizerLanguage()
        .ok()
        .and_then(|l| l.LanguageTag().ok())
        .map(|s| s.to_string())
        .unwrap_or_else(|| pack.active_language.clone());
    Ok((eng, tag))
}

#[cfg(windows)]
fn extract_ocr_line(
    line: &windows::Media::Ocr::OcrLine,
    offset_x: i32,
    offset_y: i32,
) -> OcrLine {
    let line_text = line.Text().map(|s| s.to_string()).unwrap_or_default();
    let mut words_out = Vec::new();
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;

    if let Ok(words_view) = line.Words() {
        let wc = words_view.Size().unwrap_or(0);
        for j in 0..wc {
            let Ok(word) = words_view.GetAt(j) else {
                continue;
            };
            let word_text = word.Text().map(|s| s.to_string()).unwrap_or_default();
            let rect = word.BoundingRect().unwrap_or_default();
            let x = (rect.X.floor() as i32).saturating_add(offset_x);
            let y = (rect.Y.floor() as i32).saturating_add(offset_y);
            let w = rect.Width.ceil().max(1.0) as u32;
            let h = rect.Height.ceil().max(1.0) as u32;
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x.saturating_add(w as i32));
            max_y = max_y.max(y.saturating_add(h as i32));

            words_out.push(OcrWord {
                text: word_text,
                bounds: BoundingBox::new(x, y, w, h),
            });
        }
    }

    let line_bounds = (min_x < max_x && min_y < max_y).then(|| {
        BoundingBox::new(
            min_x,
            min_y,
            (max_x - min_x) as u32,
            (max_y - min_y) as u32,
        )
    });

    OcrLine {
        text: line_text,
        bounds: line_bounds,
        words: words_out,
    }
}

#[cfg(windows)]
fn recognize_png_windows(
    png_bytes: &[u8],
    requested_language: Option<&str>,
    region: Option<BoundingBox>,
    pack: &OcrLanguagePackStatus,
) -> Result<(String, bool, Vec<OcrLine>), String> {
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
    use windows::Storage::Streams::DataWriter;

    let (full_w, full_h, full_bgra) = decode_png_to_bgra8(png_bytes)?;
    let (width, height, bgra, offset_x, offset_y) =
        crop_bgra_region(full_w, full_h, full_bgra, region)?;

    let writer = DataWriter::new().map_err(|e| format!("WinRT DataWriter::new failed: {e}"))?;
    writer
        .WriteBytes(&bgra)
        .map_err(|e| format!("WinRT DataWriter::WriteBytes failed: {e}"))?;
    let buffer = writer
        .DetachBuffer()
        .map_err(|e| format!("WinRT DataWriter::DetachBuffer failed: {e}"))?;

    let bitmap = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
        &buffer,
        BitmapPixelFormat::Bgra8,
        width as i32,
        height as i32,
        BitmapAlphaMode::Premultiplied,
    )
    .map_err(|e| format!("SoftwareBitmap::CreateCopyWithAlphaFromBuffer failed: {e}"))?;

    let (engine, used_lang) = select_ocr_engine(requested_language, pack)?;

    let ocr_res = engine
        .RecognizeAsync(&bitmap)
        .map_err(|e| format!("OcrEngine::RecognizeAsync failed to start: {e}"))?
        .get()
        .map_err(|e| format!("OcrEngine::RecognizeAsync failed: {e}"))?;

    let lines_view = ocr_res
        .Lines()
        .map_err(|e| format!("OcrResult::Lines failed: {e}"))?;
    let line_count = lines_view.Size().unwrap_or(0);

    let mut out_lines = Vec::with_capacity(line_count as usize);
    for i in 0..line_count {
        let Ok(line) = lines_view.GetAt(i) else {
            continue;
        };
        out_lines.push(extract_ocr_line(&line, offset_x, offset_y));
    }

    let hindi_used = used_lang.to_ascii_lowercase().starts_with("hi");
    Ok((used_lang, hindi_used, out_lines))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::encode_rgba_to_png;
    use zeroize::Zeroizing;

    /// Renders crisp black text on a white canvas using Win32 GDI so tests can exercise
    /// real `Windows.Media.Ocr` recognition without any external test image fixtures.
    #[cfg(windows)]
    fn render_text_png(lines: &[&str], width: u32, height: u32) -> Vec<u8> {
        use std::ffi::c_void;
        use windows::Win32::Foundation::{COLORREF, HWND, RECT};
        use windows::Win32::Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, CreateFontW, CreateSolidBrush, DeleteDC,
            DeleteObject, DrawTextW, FillRect, GdiFlush, GetDC, ReleaseDC, SelectObject,
            SetBkColor, SetTextColor, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CLIP_DEFAULT_PRECIS,
            DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS, DT_LEFT, DT_WORDBREAK, FF_DONTCARE,
            FW_SEMIBOLD, HGDIOBJ, OUT_DEFAULT_PRECIS, PROOF_QUALITY,
        };

        unsafe {
            let hdc_screen = GetDC(HWND::default());
            let hdc_mem = CreateCompatibleDC(hdc_screen);

            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    biHeight: -(height as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };

            let mut bits_ptr: *mut c_void = std::ptr::null_mut();
            let hbmp =
                CreateDIBSection(hdc_mem, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0).unwrap();
            let old_bmp = SelectObject(hdc_mem, HGDIOBJ(hbmp.0));

            let white_brush = CreateSolidBrush(COLORREF(0x00FFFFFF));
            let full_rect = RECT {
                left: 0,
                top: 0,
                right: width as i32,
                bottom: height as i32,
            };
            FillRect(hdc_mem, &full_rect, white_brush);
            let _ = DeleteObject(HGDIOBJ(white_brush.0));

            let mut face = [0u16; 32];
            for (i, u) in "Segoe UI".encode_utf16().enumerate() {
                face[i] = u;
            }
            let hfont = CreateFontW(
                -36,
                0,
                0,
                0,
                FW_SEMIBOLD.0 as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET.0 as u32,
                OUT_DEFAULT_PRECIS.0 as u32,
                CLIP_DEFAULT_PRECIS.0 as u32,
                PROOF_QUALITY.0 as u32,
                (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32,
                windows::core::PCWSTR(face.as_ptr()),
            );
            let old_font = SelectObject(hdc_mem, HGDIOBJ(hfont.0));
            SetBkColor(hdc_mem, COLORREF(0x00FFFFFF));
            SetTextColor(hdc_mem, COLORREF(0x00000000));

            let joined = lines.join("\r\n");
            let mut wide: Vec<u16> = joined.encode_utf16().collect();
            let mut draw_rect = RECT {
                left: 24,
                top: 24,
                right: (width - 24) as i32,
                bottom: (height - 24) as i32,
            };
            DrawTextW(hdc_mem, &mut wide, &mut draw_rect, DT_LEFT | DT_WORDBREAK);
            let _ = GdiFlush();

            let byte_len = (width as usize) * (height as usize) * 4;
            let bgra = std::slice::from_raw_parts(bits_ptr as *const u8, byte_len);
            let mut rgba = vec![0u8; byte_len];
            for (src, dst) in bgra.chunks_exact(4).zip(rgba.chunks_exact_mut(4)) {
                dst[0] = src[2];
                dst[1] = src[1];
                dst[2] = src[0];
                dst[3] = 255;
            }

            let _ = SelectObject(hdc_mem, old_font);
            let _ = DeleteObject(HGDIOBJ(hfont.0));
            let _ = SelectObject(hdc_mem, old_bmp);
            let _ = DeleteObject(HGDIOBJ(hbmp.0));
            let _ = DeleteDC(hdc_mem);
            let _ = ReleaseDC(HWND::default(), hdc_screen);

            encode_rgba_to_png(&rgba, width, height).unwrap()
        }
    }

    #[test]
    fn check_language_pack_returns_valid_windows_ocr_status() {
        let status = check_language_pack();
        assert_eq!(status.required_capability, HINDI_OCR_REQUIRED_CAPABILITY);
        assert_eq!(status.install_command, HINDI_OCR_INSTALL_COMMAND);
        assert!(!status.active_language.is_empty());
        assert!(!status.notice.is_empty());
        if !status.hindi_installed {
            assert!(status.notice.contains("Language.Basic~~~hi-IN"));
        }
    }

    #[test]
    fn captcha_region_and_text_refusals_enforce_section_5_1() {
        let reg = RedactionRegistry::new();

        // Pre-OCR explicit isCaptchaRegion flag.
        let res1 = recognize(
            &OcrRecognizeRequest {
                is_captcha_region: true,
                ..Default::default()
            },
            &reg,
        )
        .expect("captcha refusal should succeed cleanly");
        assert!(res1.captcha_refused);
        assert!(res1.text.is_empty());
        assert!(res1.lines.is_empty());

        // Pre-OCR regionLabel cue.
        let res2 = recognize(
            &OcrRecognizeRequest {
                region_label: Some("IRCTC Login reCAPTCHA Box".to_string()),
                ..Default::default()
            },
            &reg,
        )
        .expect("label captcha refusal");
        assert!(res2.captcha_refused);
        assert!(res2.text.is_empty());

        // Post-OCR text cue refusal.
        let pack = check_language_pack();
        let post = postprocess_ocr_lines(
            "en-US".to_string(),
            false,
            vec![OcrLine {
                text: "Please verify you are human - reCAPTCHA".to_string(),
                bounds: Some(BoundingBox::new(0, 0, 200, 30)),
                words: vec![],
            }],
            &pack,
            &reg,
            1.0,
        );
        assert!(post.captcha_refused);
        assert!(post.text.is_empty());
        assert!(post.lines.is_empty());
    }

    #[test]
    fn postprocess_redacts_single_and_split_word_vault_secrets() {
        let reg = RedactionRegistry::new();
        reg.register_secret(
            "ocr_pin",
            Zeroizing::new("KartaSecret 8842".to_string()),
        );
        let pack = check_language_pack();

        let res = postprocess_ocr_lines(
            "en-US".to_string(),
            false,
            vec![OcrLine {
                text: "Token KartaSecret 8842 confirmed".to_string(),
                bounds: Some(BoundingBox::new(10, 10, 300, 30)),
                words: vec![
                    OcrWord {
                        text: "Token".to_string(),
                        bounds: BoundingBox::new(10, 10, 50, 30),
                    },
                    OcrWord {
                        text: "KartaSecret".to_string(),
                        bounds: BoundingBox::new(70, 10, 90, 30),
                    },
                    OcrWord {
                        text: "8842".to_string(),
                        bounds: BoundingBox::new(170, 10, 40, 30),
                    },
                    OcrWord {
                        text: "confirmed".to_string(),
                        bounds: BoundingBox::new(220, 10, 80, 30),
                    },
                ],
            }],
            &pack,
            &reg,
            2.0,
        );

        assert!(!res.captcha_refused);
        assert_eq!(res.redacted_count, 1);
        assert_eq!(res.text, "Token [vault:ocr_pin] confirmed");
        assert!(!res.text.contains("KartaSecret"));
        assert!(!res.text.contains("8842"));
        for w in &res.lines[0].words {
            assert!(!w.text.contains("KartaSecret"));
            assert!(!w.text.contains("8842"));
        }
    }

    #[cfg(windows)]
    #[test]
    fn live_windows_media_ocr_recognizes_text_redacts_secret_and_refuses_captcha() {
        let pack = check_language_pack();
        if pack.installed_languages.is_empty() {
            return;
        }

        // Live OCR + vault secret redaction on rendered PNG.
        let canary = "KartaCanary9942";
        let png = render_text_png(&["Karta Portal Status", &format!("Token {canary} OK")], 640, 200);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png);

        let reg = RedactionRegistry::new();
        reg.register_secret("ocr_canary", Zeroizing::new(canary.to_string()));

        let res = recognize(
            &OcrRecognizeRequest {
                png_base64: Some(b64),
                ..Default::default()
            },
            &reg,
        )
        .expect("live Windows.Media.Ocr recognize");

        assert!(!res.captcha_refused);
        assert!(
            res.text.contains("Karta") || res.text.contains("Portal"),
            "expected OCR text, got: '{}'",
            res.text
        );
        assert!(
            res.text.contains("[vault:ocr_canary]"),
            "expected redacted vault tag in OCR text, got: '{}'",
            res.text
        );
        assert!(!res.text.contains(canary), "secret leaked in OCR text!");
        assert!(res.redacted_count >= 1);
        for line in &res.lines {
            assert!(!line.text.contains(canary), "secret leaked in OCR line!");
            for word in &line.words {
                assert!(!word.text.contains(canary), "secret leaked in OCR word!");
            }
        }

        // Live rendered CAPTCHA image -> post-OCR CAPTCHA refusal.
        let captcha_png = render_text_png(&["Verify you are human", "reCAPTCHA check"], 640, 200);
        let captcha_b64 = base64::engine::general_purpose::STANDARD.encode(&captcha_png);
        let cap_res = recognize(
            &OcrRecognizeRequest {
                png_base64: Some(captcha_b64),
                ..Default::default()
            },
            &reg,
        )
        .expect("live CAPTCHA OCR");
        assert!(cap_res.captcha_refused, "expected CAPTCHA refusal on rendered challenge");
        assert!(cap_res.text.is_empty());
        assert!(cap_res.lines.is_empty());
    }
}
