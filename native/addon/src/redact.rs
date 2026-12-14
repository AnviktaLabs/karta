//! Observation text and PNG screenshot bounding-box redaction (§5.2).
//!
//! - `redact_text`: replaces exact, whitespace/hyphen-normalized, RFC-3986 URL-encoded,
//!   JS `encodeURIComponent`, `+` form-encoded, JSON-escaped, and HTML-escaped variants
//!   of active vault secret values with `[vault:<key>]` (sorted longest-first in a
//!   single non-re-entrant pass to prevent partial leaks or tag corruption).
//! - `redact_png_bboxes`: decodes PNG bytes, blacks out every pixel inside each
//!   bounding box (with optional padding, clamped to image bounds) to solid RGBA
//!   `(0, 0, 0, 255)`, and re-encodes valid PNG bytes.

use png::{BitDepth, ColorType, Decoder, Encoder, Transformations};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use thiserror::Error;

const MIN_SECRET_LEN: usize = 3;

#[derive(Debug, Error)]
pub enum RedactError {
    #[error("failed to decode PNG image: {0}")]
    PngDecode(String),
    #[error("failed to encode redacted PNG image: {0}")]
    PngEncode(String),
    #[error("unsupported PNG color format: {0:?}")]
    UnsupportedColorType(ColorType),
    #[error("invalid PNG dimensions ({width}x{height})")]
    InvalidDimensions { width: u32, height: u32 },
}

/// Rectangular bounding box (in pixels) to black out on a screenshot.
#[derive(Debug, Clone, PartialEq)]
pub struct RedactionBox {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub padding: Option<f64>,
}

/// Detailed result of redacting active secrets from observation text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedactedTextResult {
    pub text: String,
    pub redacted_count: usize,
    pub matched_keys: Vec<String>,
}

fn sanitize_key(key: &str) -> String {
    let cleaned: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .collect();
    if cleaned.is_empty() {
        "redacted".to_string()
    } else {
        cleaned
    }
}

fn percent_encode(input: &str, js_compat: bool, space_as_plus: bool, lowercase_hex: bool) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for &b in input.as_bytes() {
        if space_as_plus && b == b' ' {
            out.push('+');
            continue;
        }
        let unreserved = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'~')
            || (js_compat && matches!(b, b'!' | b'\'' | b'(' | b')' | b'*'));
        if unreserved {
            out.push(b as char);
        } else if lowercase_hex {
            out.push_str(&format!("%{:02x}", b));
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn json_escape_inner(input: &str) -> Option<String> {
    let serialized = serde_json::to_string(input).ok()?;
    if serialized.len() >= 2 {
        Some(serialized[1..serialized.len() - 1].to_string())
    } else {
        None
    }
}

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn collect_literal_variants(value: &str) -> Vec<String> {
    let mut set = HashSet::new();
    let mut push = |s: String| {
        if s.trim().len() >= MIN_SECRET_LEN {
            set.insert(s);
        }
    };

    push(value.to_string());
    let trimmed = value.trim();
    if trimmed != value {
        push(trimmed.to_string());
    }

    let collapsed_ws = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    push(collapsed_ws.clone());

    let stripped_ws: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    push(stripped_ws);

    let stripped_hyphens: String = trimmed.chars().filter(|&c| c != '-').collect();
    push(stripped_hyphens);

    let stripped_ws_hyphens: String = trimmed
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect();
    push(stripped_ws_hyphens);

    let hyphens_to_space = trimmed
        .replace('-', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    push(hyphens_to_space);

    let space_to_hyphens = collapsed_ws.replace(' ', "-");
    push(space_to_hyphens);

    // RFC-3986 URL-encoded, JS encodeURIComponent, and `+` form-encoded (upper & lower hex)
    for base in [value, trimmed] {
        if base.len() < MIN_SECRET_LEN {
            continue;
        }
        push(percent_encode(base, false, false, false));
        push(percent_encode(base, false, false, true));
        push(percent_encode(base, true, false, false));
        push(percent_encode(base, true, false, true));
        push(percent_encode(base, false, true, false));
        push(percent_encode(base, false, true, true));
        push(percent_encode(base, true, true, false));
        push(percent_encode(base, true, true, true));

        if let Some(escaped) = json_escape_inner(base) {
            push(escaped.clone());
            if escaped.contains('/') {
                push(escaped.replace('/', r"\/"));
            }
        }

        let html = html_escape(base);
        if html != base {
            push(html);
        }
    }

    set.into_iter().collect()
}

fn build_flexible_separator_pattern(value: &str) -> Option<(usize, Regex)> {
    let trimmed = value.trim();
    let has_sep = trimmed.chars().any(|c| c.is_whitespace() || c == '-');
    if !has_sep {
        return None;
    }
    let parts: Vec<&str> = trimmed
        .split(|c: char| c.is_whitespace() || c == '-')
        .filter(|p| !p.is_empty())
        .collect();
    if parts.len() < 2 {
        return None;
    }
    let core_len: usize = parts.iter().map(|p| p.len()).sum();
    if core_len < MIN_SECRET_LEN {
        return None;
    }
    let pattern = parts
        .iter()
        .map(|p| regex::escape(p))
        .collect::<Vec<_>>()
        .join(r"[\s-]+");
    let re = Regex::new(&pattern).ok()?;
    Some((core_len, re))
}

/// Fail-closed longest-first literal redaction fallback used if `Regex::new`
/// ever exceeds compiled size limits with many active secrets.
/// Operates exclusively on unredacted segments so inserted `[vault:...]` tags
/// can never be corrupted.
fn redact_literals_fallback(
    text: &str,
    candidates: &[String],
    candidate_owners: &HashMap<String, (String, String)>,
    matched_keys_set: &mut HashSet<String>,
    matched_keys: &mut Vec<String>,
    redacted_count: &mut usize,
) -> Vec<(String, bool)> {
    let mut segments: Vec<(String, bool)> = vec![(text.to_string(), false)];
    for candidate in candidates {
        if candidate.is_empty() {
            continue;
        }
        let Some((safe_key, label)) = candidate_owners.get(candidate) else {
            continue;
        };
        let mut next_segments = Vec::with_capacity(segments.len());
        for (seg_text, is_redacted) in segments {
            if is_redacted || !seg_text.contains(candidate.as_str()) {
                next_segments.push((seg_text, is_redacted));
                continue;
            }
            let mut rest = seg_text.as_str();
            while let Some(pos) = rest.find(candidate.as_str()) {
                if pos > 0 {
                    next_segments.push((rest[..pos].to_string(), false));
                }
                next_segments.push((label.clone(), true));
                *redacted_count += 1;
                if matched_keys_set.insert(safe_key.clone()) {
                    matched_keys.push(safe_key.clone());
                }
                rest = &rest[pos + candidate.len()..];
            }
            if !rest.is_empty() {
                next_segments.push((rest.to_string(), false));
            }
        }
        segments = next_segments;
    }
    segments
}

fn apply_flexible_separator_pass(
    mut segments: Vec<(String, bool)>,
    normalized_secrets: &[(String, String, String)],
    matched_keys_set: &mut HashSet<String>,
    matched_keys: &mut Vec<String>,
    redacted_count: &mut usize,
) -> Vec<(String, bool)> {
    let mut flex_patterns: Vec<(usize, Regex, String, String)> = normalized_secrets
        .iter()
        .filter_map(|(safe_key, label, value)| {
            build_flexible_separator_pattern(value)
                .map(|(core_len, re)| (core_len, re, safe_key.clone(), label.clone()))
        })
        .collect();
    flex_patterns.sort_by(|a, b| b.0.cmp(&a.0));

    for (_, re, safe_key, label) in flex_patterns {
        let mut next_segments = Vec::with_capacity(segments.len());
        for (seg_text, is_redacted) in segments {
            if is_redacted {
                next_segments.push((seg_text, true));
                continue;
            }
            let mut last = 0usize;
            for m in re.find_iter(&seg_text) {
                if m.start() > last {
                    next_segments.push((seg_text[last..m.start()].to_string(), false));
                }
                next_segments.push((label.clone(), true));
                *redacted_count += 1;
                if matched_keys_set.insert(safe_key.clone()) {
                    matched_keys.push(safe_key.clone());
                }
                last = m.end();
            }
            if last == 0 {
                next_segments.push((seg_text, false));
            } else if last < seg_text.len() {
                next_segments.push((seg_text[last..].to_string(), false));
            }
        }
        segments = next_segments;
    }
    segments
}

/// Redacts all active secret values from `text`, returning `(redacted_text, replacement_count)`.
pub fn redact_text(text: &str, secrets: &[(String, String)]) -> (String, usize) {
    let res = redact_text_detailed(text, secrets);
    (res.text, res.redacted_count)
}

/// Detailed redaction returning the scrubbed text, replacement count, and unique matched key names.
pub fn redact_text_detailed(text: &str, secrets: &[(String, String)]) -> RedactedTextResult {
    if text.is_empty() || secrets.is_empty() {
        return RedactedTextResult {
            text: text.to_string(),
            redacted_count: 0,
            matched_keys: Vec::new(),
        };
    }

    // Sort secrets longest-first so longer secrets claim ownership of shared variants.
    let mut normalized_secrets: Vec<(String, String, String)> = secrets
        .iter()
        .filter(|(_, v)| v.trim().len() >= MIN_SECRET_LEN)
        .map(|(k, v)| {
            let safe_key = sanitize_key(k);
            let label = format!("[vault:{safe_key}]");
            (safe_key, label, v.clone())
        })
        .collect();

    if normalized_secrets.is_empty() {
        return RedactedTextResult {
            text: text.to_string(),
            redacted_count: 0,
            matched_keys: Vec::new(),
        };
    }

    normalized_secrets.sort_by(|a, b| b.2.len().cmp(&a.2.len()).then_with(|| a.0.cmp(&b.0)));

    // Collect every literal variant globally and sort longest-first.
    let mut candidate_owners: HashMap<String, (String, String)> = HashMap::new();
    for (safe_key, label, value) in &normalized_secrets {
        for variant in collect_literal_variants(value) {
            candidate_owners
                .entry(variant)
                .or_insert_with(|| (safe_key.clone(), label.clone()));
        }
    }

    let mut candidates: Vec<String> = candidate_owners.keys().cloned().collect();
    candidates.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));

    let mut matched_keys_set = HashSet::new();
    let mut matched_keys = Vec::new();
    let mut redacted_count = 0usize;

    // Pass 1: single forward scan using leftmost-first longest-ordered literal alternation.
    // Segments carry (text_slice, already_redacted_flag) so Pass 2 never corrupts `[vault:...]`.
    let mut segments: Vec<(String, bool)> = Vec::new();
    if !candidates.is_empty() {
        let alternation = candidates
            .iter()
            .map(|c| regex::escape(c))
            .collect::<Vec<_>>()
            .join("|");
        if let Ok(re) = Regex::new(&alternation) {
            let mut last = 0usize;
            for m in re.find_iter(text) {
                if m.start() > last {
                    segments.push((text[last..m.start()].to_string(), false));
                }
                if let Some((safe_key, label)) = candidate_owners.get(m.as_str()) {
                    segments.push((label.clone(), true));
                    redacted_count += 1;
                    if matched_keys_set.insert(safe_key.clone()) {
                        matched_keys.push(safe_key.clone());
                    }
                } else {
                    segments.push((m.as_str().to_string(), false));
                }
                last = m.end();
            }
            if last < text.len() {
                segments.push((text[last..].to_string(), false));
            }
        } else {
            // Fail closed if compiled regex exceeds size limits: apply deterministic
            // longest-first literal scan over unredacted segments.
            segments = redact_literals_fallback(
                text,
                &candidates,
                &candidate_owners,
                &mut matched_keys_set,
                &mut matched_keys,
                &mut redacted_count,
            );
        }
    } else {
        segments.push((text.to_string(), false));
    }

    // Pass 2: flexible whitespace/hyphen separator matching only on unredacted segments.
    let segments = apply_flexible_separator_pass(
        segments,
        &normalized_secrets,
        &mut matched_keys_set,
        &mut matched_keys,
        &mut redacted_count,
    );

    let mut final_text = String::with_capacity(text.len());
    for (seg, _) in segments {
        final_text.push_str(&seg);
    }

    RedactedTextResult {
        text: final_text,
        redacted_count,
        matched_keys,
    }
}

fn normalize_to_rgba(
    color_type: ColorType,
    frame_bytes: &[u8],
    pixel_count: usize,
) -> Result<Vec<u8>, RedactError> {
    match color_type {
        ColorType::Rgba => {
            if frame_bytes.len() < pixel_count * 4 {
                return Err(RedactError::PngDecode("truncated RGBA frame".to_string()));
            }
            Ok(frame_bytes[..pixel_count * 4].to_vec())
        }
        ColorType::Rgb => {
            if frame_bytes.len() < pixel_count * 3 {
                return Err(RedactError::PngDecode("truncated RGB frame".to_string()));
            }
            let mut out = Vec::with_capacity(pixel_count * 4);
            for chunk in frame_bytes[..pixel_count * 3].chunks_exact(3) {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
            Ok(out)
        }
        ColorType::Grayscale => {
            if frame_bytes.len() < pixel_count {
                return Err(RedactError::PngDecode(
                    "truncated grayscale frame".to_string(),
                ));
            }
            let mut out = Vec::with_capacity(pixel_count * 4);
            for &g in &frame_bytes[..pixel_count] {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            Ok(out)
        }
        ColorType::GrayscaleAlpha => {
            if frame_bytes.len() < pixel_count * 2 {
                return Err(RedactError::PngDecode(
                    "truncated grayscale+alpha frame".to_string(),
                ));
            }
            let mut out = Vec::with_capacity(pixel_count * 4);
            for chunk in frame_bytes[..pixel_count * 2].chunks_exact(2) {
                out.extend_from_slice(&[chunk[0], chunk[0], chunk[0], chunk[1]]);
            }
            Ok(out)
        }
        other => Err(RedactError::UnsupportedColorType(other)),
    }
}

fn blackout_bbox(rgba: &mut [u8], width: u32, height: u32, bbox: &RedactionBox) {
    if !bbox.x.is_finite()
        || !bbox.y.is_finite()
        || !bbox.width.is_finite()
        || !bbox.height.is_finite()
        || bbox.width <= 0.0
        || bbox.height <= 0.0
    {
        return;
    }
    let w_usize = width as usize;
    let h_usize = height as usize;
    let w_f64 = width as f64;
    let h_f64 = height as f64;
    let pad = bbox
        .padding
        .filter(|p| p.is_finite() && *p > 0.0)
        .unwrap_or(0.0);

    let x0 = (bbox.x - pad).floor().clamp(0.0, w_f64) as usize;
    let y0 = (bbox.y - pad).floor().clamp(0.0, h_f64) as usize;
    let x1 = (bbox.x + bbox.width + pad).ceil().clamp(0.0, w_f64) as usize;
    let y1 = (bbox.y + bbox.height + pad).ceil().clamp(0.0, h_f64) as usize;
    if x0 >= x1 || y0 >= y1 {
        return;
    }

    for py in y0..y1.min(h_usize) {
        let row_offset = py * w_usize * 4;
        for px in x0..x1.min(w_usize) {
            let idx = row_offset + px * 4;
            rgba[idx] = 0;
            rgba[idx + 1] = 0;
            rgba[idx + 2] = 0;
            rgba[idx + 3] = 255;
        }
    }
}

/// Decodes `png_bytes`, blacks out every pixel inside each `RedactionBox` to solid
/// RGBA `(0, 0, 0, 255)` (with optional padding, clamped safely to image bounds),
/// and re-encodes valid 8-bit RGBA PNG bytes.
pub fn redact_png_bboxes(
    png_bytes: &[u8],
    bboxes: &[RedactionBox],
) -> Result<Vec<u8>, RedactError> {
    if png_bytes.is_empty() {
        return Err(RedactError::PngDecode("empty PNG input".to_string()));
    }

    let mut decoder = Decoder::new(Cursor::new(png_bytes));
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);

    let mut reader = decoder
        .read_info()
        .map_err(|e| RedactError::PngDecode(e.to_string()))?;

    let mut raw_buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut raw_buf)
        .map_err(|e| RedactError::PngDecode(e.to_string()))?;

    let width = info.width;
    let height = info.height;
    if width == 0 || height == 0 {
        return Err(RedactError::InvalidDimensions { width, height });
    }

    let pixel_count = (width as usize)
        .checked_mul(height as usize)
        .ok_or(RedactError::InvalidDimensions { width, height })?;
    let frame_bytes = &raw_buf[..info.buffer_size()];

    // Normalize decoded image to 8-bit RGBA so output pixels are always exact RGBA (0, 0, 0, 255).
    let mut rgba = normalize_to_rgba(info.color_type, frame_bytes, pixel_count)?;
    for bbox in bboxes {
        blackout_bbox(&mut rgba, width, height, bbox);
    }

    let mut out = Vec::new();
    {
        let mut encoder = Encoder::new(&mut out, width, height);
        encoder.set_color(ColorType::Rgba);
        encoder.set_depth(BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| RedactError::PngEncode(e.to_string()))?;
        writer
            .write_image_data(&rgba)
            .map_err(|e| RedactError::PngEncode(e.to_string()))?;
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_solid_png(width: u32, height: u32, color_type: ColorType, rgb: [u8; 3]) -> Vec<u8> {
        let mut buf = Vec::new();
        let mut encoder = Encoder::new(&mut buf, width, height);
        encoder.set_color(color_type);
        encoder.set_depth(BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        let data = match color_type {
            ColorType::Rgb => rgb.repeat((width * height) as usize),
            ColorType::Rgba => [rgb[0], rgb[1], rgb[2], 255].repeat((width * height) as usize),
            _ => unreachable!(),
        };
        writer.write_image_data(&data).unwrap();
        drop(writer);
        buf
    }

    fn decode_rgba(png_bytes: &[u8]) -> (u32, u32, Vec<u8>) {
        let decoder = Decoder::new(Cursor::new(png_bytes));
        let mut reader = decoder.read_info().unwrap();
        let mut buf = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buf).unwrap();
        assert_eq!(info.color_type, ColorType::Rgba);
        buf.truncate(info.buffer_size());
        (info.width, info.height, buf)
    }

    #[test]
    fn redacts_exact_normalized_url_form_and_json_variants_longest_first() {
        let secrets = vec![
            ("short_key".to_string(), "Secret".to_string()),
            ("full_pass".to_string(), "Secret-Pass 99!\"/\\".to_string()),
            ("card_pin".to_string(), "4111-2222-3333".to_string()),
        ];

        let input = concat!(
            "exact=Secret-Pass 99!\"/\\ | ",
            "rfc3986=Secret-Pass%2099%21%22%2F%5C | ",
            "js_url=Secret-Pass%2099!%22%2F%5C | ",
            "form=Secret-Pass+99%21%22%2F%5C | ",
            "json=Secret-Pass 99!\\\"/\\\\ | ",
            "card_spaces=4111   2222 - 3333 | ",
            "card_compact=411122223333 | ",
            "short=Secret"
        );

        let res = redact_text_detailed(input, &secrets);
        assert!(!res.text.contains("Secret"));
        assert!(!res.text.contains("99!"));
        assert!(!res.text.contains("4111"));
        assert!(!res.text.contains("2222"));
        assert!(!res.text.contains("3333"));
        assert_eq!(
            res.text,
            "exact=[vault:full_pass] | rfc3986=[vault:full_pass] | js_url=[vault:full_pass] | form=[vault:full_pass] | json=[vault:full_pass] | card_spaces=[vault:card_pin] | card_compact=[vault:card_pin] | short=[vault:short_key]"
        );
        assert_eq!(res.redacted_count, 8);
        assert!(res.matched_keys.contains(&"full_pass".to_string()));
        assert!(res.matched_keys.contains(&"card_pin".to_string()));
        assert!(res.matched_keys.contains(&"short_key".to_string()));
    }

    #[test]
    fn does_not_corrupt_inserted_vault_tags() {
        // Even if a secret value matches a substring like "vault" or another key name,
        // single-pass redaction must not corrupt `[vault:...]`.
        let secrets = vec![("vault".to_string(), "vault".to_string())];
        let (out, count) = redact_text("token is vault here", &secrets);
        assert_eq!(out, "token is [vault:vault] here");
        assert_eq!(count, 1);
    }

    #[test]
    fn blacks_out_png_bboxes_with_clamping_and_padding() {
        let orig = make_solid_png(20, 20, ColorType::Rgb, [200, 100, 50]);
        let redacted = redact_png_bboxes(
            &orig,
            &[
                RedactionBox {
                    x: 5.2,
                    y: 4.8,
                    width: 4.1,
                    height: 3.1,
                    padding: Some(1.0),
                },
                // Partially out-of-bounds box must clamp without panicking
                RedactionBox {
                    x: -3.0,
                    y: 18.0,
                    width: 6.0,
                    height: 10.0,
                    padding: None,
                },
            ],
        )
        .expect("redact_png_bboxes");

        let (w, h, rgba) = decode_rgba(&redacted);
        assert_eq!((w, h), (20, 20));

        let px = |x: usize, y: usize| -> [u8; 4] {
            let idx = (y * 20 + x) * 4;
            [rgba[idx], rgba[idx + 1], rgba[idx + 2], rgba[idx + 3]]
        };

        // Inside first box (x: floor(4.2)=4..ceil(10.3)=11, y: floor(3.8)=3..ceil(8.9)=9)
        assert_eq!(px(4, 3), [0, 0, 0, 255]);
        assert_eq!(px(7, 6), [0, 0, 0, 255]);
        assert_eq!(px(10, 8), [0, 0, 0, 255]);
        // Outside first box remains original color
        assert_eq!(px(0, 0), [200, 100, 50, 255]);
        assert_eq!(px(15, 15), [200, 100, 50, 255]);
        // Clamped second box (x: 0..3, y: 18..20)
        assert_eq!(px(0, 18), [0, 0, 0, 255]);
        assert_eq!(px(2, 19), [0, 0, 0, 255]);
        assert_eq!(px(4, 19), [200, 100, 50, 255]);
    }

    #[test]
    fn rejects_invalid_png_bytes() {
        assert!(redact_png_bboxes(b"not a png", &[]).is_err());
    }

    #[test]
    fn literal_fallback_redacts_longest_first_without_tag_corruption() {
        let mut owners = HashMap::new();
        owners.insert(
            "Secret-Long-99".to_string(),
            ("long_key".to_string(), "[vault:long_key]".to_string()),
        );
        owners.insert(
            "Secret".to_string(),
            ("short_key".to_string(), "[vault:short_key]".to_string()),
        );
        owners.insert(
            "vault".to_string(),
            ("vault".to_string(), "[vault:vault]".to_string()),
        );
        let candidates = vec![
            "Secret-Long-99".to_string(),
            "Secret".to_string(),
            "vault".to_string(),
        ];
        let mut matched_set = HashSet::new();
        let mut matched = Vec::new();
        let mut count = 0usize;
        let segs = redact_literals_fallback(
            "a=Secret-Long-99 b=Secret c=vault",
            &candidates,
            &owners,
            &mut matched_set,
            &mut matched,
            &mut count,
        );
        let out: String = segs.into_iter().map(|(s, _)| s).collect();
        assert_eq!(out, "a=[vault:long_key] b=[vault:short_key] c=[vault:vault]");
        assert_eq!(count, 3);
        assert_eq!(
            matched,
            vec![
                "long_key".to_string(),
                "short_key".to_string(),
                "vault".to_string()
            ]
        );
    }
}
