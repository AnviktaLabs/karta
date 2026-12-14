//! Window/desktop screenshot capture + active secret redaction registry (§3, §5.2).
//!
//! Responsibilities:
//! - Maintains the host's in-memory active vault secret redaction table (zeroized on drop)
//!   and per-window secret-field bounding boxes (both screen and window-relative).
//! - Captures target Win32 windows (`PrintWindow(PW_RENDERFULLCONTENT)` with `BitBlt` fallback)
//!   or the interactive desktop into RGBA pixels, encodes valid PNG bytes, and applies
//!   `karta_native_addon::redact::redact_png_bboxes` over ALL tracked secret boxes plus
//!   any caller-supplied `redactBboxes` — failing closed if redaction cannot run.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use zeroize::Zeroizing;

/// Axis-aligned rectangle matching `BoundingBoxSchema` in `packages/shared`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BoundingBox {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl BoundingBox {
    pub fn new(x: i32, y: i32, width: u32, height: u32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    pub fn center(&self) -> (i32, i32) {
        (
            self.x.saturating_add((self.width / 2) as i32),
            self.y.saturating_add((self.height / 2) as i32),
        )
    }

    pub fn is_empty(&self) -> bool {
        self.width == 0 || self.height == 0
    }
}

/// Caller-supplied or returned redaction box matching `RedactionBoxSchema`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RedactionBoxDto {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub padding: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Flexible deserialization input for `redactBboxes` (accepts integer or float coords from JSON).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionBoxInput {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub padding: Option<f64>,
    #[serde(default)]
    pub label: Option<String>,
}

impl RedactionBoxInput {
    pub fn to_dto(&self, offset_x: i32, offset_y: i32) -> RedactionBoxDto {
        RedactionBoxDto {
            x: (self.x.floor() as i32).saturating_sub(offset_x),
            y: (self.y.floor() as i32).saturating_sub(offset_y),
            width: self.width.ceil().max(0.0) as u32,
            height: self.height.ceil().max(0.0) as u32,
            padding: self.padding.map(|p| p.ceil().max(0.0) as u32),
            label: self.label.clone(),
        }
    }
}

#[derive(Debug, Clone)]
struct TrackedSecretBox {
    window_relative: BoundingBox,
    screen: BoundingBox,
    label: String,
}

/// Shared, thread-safe registry of active vault secrets and secret-field bounding boxes.
///
/// Secrets are kept inside `Zeroizing<String>` so memory is overwritten when cleared or dropped.
#[derive(Default)]
pub struct RedactionRegistry {
    secrets: Mutex<BTreeMap<String, Zeroizing<String>>>,
    secret_bboxes: Mutex<HashMap<isize, Vec<TrackedSecretBox>>>,
}

impl RedactionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a resolved `(key, secret_value)` pair for all subsequent text redactions.
    pub fn register_secret(&self, key: impl Into<String>, value: Zeroizing<String>) {
        if value.is_empty() {
            return;
        }
        let mut guard = self.secrets.lock().expect("redaction secrets lock poisoned");
        guard.insert(key.into(), value);
    }

    /// Returns the number of active vault keys tracked for redaction (never secret values!).
    pub fn active_secret_count(&self) -> usize {
        self.secrets
            .lock()
            .expect("redaction secrets lock poisoned")
            .len()
    }

    /// Returns active key names (never secret values!).
    pub fn active_secret_keys(&self) -> Vec<String> {
        self.secrets
            .lock()
            .expect("redaction secrets lock poisoned")
            .keys()
            .cloned()
            .collect()
    }

    /// Redacts every occurrence (exact, normalized, URL/form-encoded, JSON-escaped) of
    /// all active vault secrets in `input`, replacing matches with `[vault:<key>]`.
    pub fn redact_text(&self, input: &str) -> (String, usize) {
        use zeroize::Zeroize as _;
        if input.is_empty() {
            return (String::new(), 0);
        }
        let mut pairs: Vec<(String, String)> = {
            let guard = self.secrets.lock().expect("redaction secrets lock poisoned");
            if guard.is_empty() {
                return (input.to_string(), 0);
            }
            guard
                .iter()
                .map(|(k, v)| (k.clone(), v.as_str().to_string()))
                .collect()
        };

        let result = karta_native_addon::redact::redact_text(input, &pairs);
        for (_, val) in &mut pairs {
            val.zeroize();
        }
        result
    }

    /// Records the bounding box of a desktop control that received a vault secret so
    /// every future screenshot of `hwnd` (or full desktop) automatically blacks it out.
    pub fn register_secret_bbox(
        &self,
        hwnd: isize,
        screen_bbox: BoundingBox,
        window_origin: (i32, i32),
        label: impl Into<String>,
    ) {
        if screen_bbox.is_empty() {
            return;
        }
        let rel = BoundingBox {
            x: screen_bbox.x.saturating_sub(window_origin.0),
            y: screen_bbox.y.saturating_sub(window_origin.1),
            width: screen_bbox.width,
            height: screen_bbox.height,
        };
        let label_str = label.into();
        let mut guard = self
            .secret_bboxes
            .lock()
            .expect("redaction bboxes lock poisoned");
        let list = guard.entry(hwnd).or_default();
        if !list
            .iter()
            .any(|b| b.window_relative == rel && b.label == label_str)
        {
            list.push(TrackedSecretBox {
                window_relative: rel,
                screen: screen_bbox,
                label: label_str,
            });
        }
    }

    /// Returns tracked window-relative redaction boxes for `hwnd`.
    pub fn tracked_boxes_for_window(&self, hwnd: isize) -> Vec<RedactionBoxDto> {
        let guard = self
            .secret_bboxes
            .lock()
            .expect("redaction bboxes lock poisoned");
        guard
            .get(&hwnd)
            .map(|boxes| {
                boxes
                    .iter()
                    .map(|b| RedactionBoxDto {
                        x: b.window_relative.x,
                        y: b.window_relative.y,
                        width: b.window_relative.width,
                        height: b.window_relative.height,
                        padding: Some(2),
                        label: Some(b.label.clone()),
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Returns all tracked secret boxes across all windows converted to desktop-capture coords.
    pub fn tracked_boxes_for_desktop(&self, desktop_origin: (i32, i32)) -> Vec<RedactionBoxDto> {
        let guard = self
            .secret_bboxes
            .lock()
            .expect("redaction bboxes lock poisoned");
        let mut out = Vec::new();
        for boxes in guard.values() {
            for b in boxes {
                out.push(RedactionBoxDto {
                    x: b.screen.x.saturating_sub(desktop_origin.0),
                    y: b.screen.y.saturating_sub(desktop_origin.1),
                    width: b.screen.width,
                    height: b.screen.height,
                    padding: Some(2),
                    label: Some(b.label.clone()),
                });
            }
        }
        out
    }
}

/// Options for `capture.screenshot`.
#[derive(Debug, Clone, Default)]
pub struct CaptureRequest {
    pub hwnd: Option<isize>,
    pub desktop: bool,
    pub extra_redact_boxes: Vec<RedactionBoxInput>,
    pub coordinate_space_screen: bool,
    pub output_path: Option<String>,
    pub include_base64: bool,
}

/// Result returned by `capture.screenshot`, aligned with `RedactedScreenshotResultSchema`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureScreenshotResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hwnd: Option<isize>,
    pub width: u32,
    pub height: u32,
    pub window_bounds: BoundingBox,
    pub redacted_box_count: usize,
    pub redacted_boxes: Vec<RedactionBoxDto>,
    pub png_base64: String,
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_path: Option<String>,
    pub timestamp: String,
}

/// Encodes an RGBA8 buffer (`width * height * 4` bytes) into a valid PNG byte vector.
pub fn encode_rgba_to_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "Image dimensions overflow".to_string())?;
    if rgba.len() != expected {
        return Err(format!(
            "RGBA buffer size mismatch: got {}, expected {expected}",
            rgba.len()
        ));
    }

    let mut png_bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("PNG header write failed: {e}"))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| format!("PNG data write failed: {e}"))?;
    }
    Ok(png_bytes)
}

/// Applies bounding-box blackout redaction to PNG bytes using `karta-native-addon`.
///
/// Fails closed: if `boxes` is non-empty and redaction fails, returns `Err` instead of
/// leaking an unredacted image.
pub fn apply_png_redaction(
    png_bytes: &[u8],
    boxes: &[RedactionBoxDto],
) -> Result<Vec<u8>, String> {
    if boxes.is_empty() {
        return Ok(png_bytes.to_vec());
    }
    let addon_boxes: Vec<karta_native_addon::redact::RedactionBox> = boxes
        .iter()
        .map(|b| karta_native_addon::redact::RedactionBox {
            x: b.x as f64,
            y: b.y as f64,
            width: b.width as f64,
            height: b.height as f64,
            padding: b.padding.map(|p| p as f64),
        })
        .collect();
    karta_native_addon::redact::redact_png_bboxes(png_bytes, &addon_boxes)
        .map_err(|e| format!("Screenshot redaction failed (failing closed): {e}"))
}

/// Captures a Win32 window or desktop screenshot, applies automatic tracked secret-field
/// bounding-box blackout + caller-supplied `redactBboxes`, and returns redacted PNG data.
pub fn capture_screenshot(
    req: &CaptureRequest,
    redaction: &RedactionRegistry,
) -> Result<CaptureScreenshotResult, String> {
    #[cfg(windows)]
    {
        capture_windows_impl(req, redaction)
    }

    #[cfg(not(windows))]
    {
        let _ = (req, redaction);
        Err("Screenshot capture is only supported on Windows".to_string())
    }
}

#[cfg(windows)]
fn resolve_capture_target(
    req: &CaptureRequest,
) -> Result<(Option<windows::Win32::Foundation::HWND>, BoundingBox), String> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetSystemMetrics, GetWindowRect, IsIconic, IsWindow, SM_CXSCREEN,
        SM_CYSCREEN,
    };

    if req.desktop {
        let w = unsafe { GetSystemMetrics(SM_CXSCREEN) };
        let h = unsafe { GetSystemMetrics(SM_CYSCREEN) };
        if w <= 0 || h <= 0 {
            return Err("Failed to query primary desktop screen dimensions".to_string());
        }
        return Ok((None, BoundingBox::new(0, 0, w as u32, h as u32)));
    }

    let raw_hwnd = match req.hwnd {
        Some(h) if h != 0 => HWND(h as *mut c_void),
        _ => unsafe { GetForegroundWindow() },
    };
    if raw_hwnd.0.is_null() || unsafe { !IsWindow(raw_hwnd).as_bool() } {
        return Err("No valid target window found for screenshot capture".to_string());
    }
    if unsafe { IsIconic(raw_hwnd).as_bool() } {
        return Err(
            "Target window is minimized; focus/restore it before capturing screenshot".to_string(),
        );
    }

    let mut rect = RECT::default();
    unsafe { GetWindowRect(raw_hwnd, &mut rect) }
        .map_err(|e| format!("GetWindowRect failed: {e}"))?;
    let w = rect.right - rect.left;
    let h = rect.bottom - rect.top;
    if w <= 0 || h <= 0 {
        return Err(format!("Target window has non-positive dimensions ({w}x{h})"));
    }
    Ok((
        Some(raw_hwnd),
        BoundingBox::new(rect.left, rect.top, w as u32, h as u32),
    ))
}

#[cfg(windows)]
fn capture_rgba_pixels(
    target_hwnd: Option<windows::Win32::Foundation::HWND>,
    bounds: BoundingBox,
) -> Result<Vec<u8>, String> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC,
        ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS,
        HBITMAP, HDC, HGDIOBJ, SRCCOPY,
    };
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};

    struct ScreenDcGuard(HWND, HDC);
    impl Drop for ScreenDcGuard {
        fn drop(&mut self) {
            if !self.1.is_invalid() {
                unsafe {
                    let _ = ReleaseDC(self.0, self.1);
                }
            }
        }
    }

    struct MemDcGuard(HDC);
    impl Drop for MemDcGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = DeleteDC(self.0);
                }
            }
        }
    }

    struct DibGuard {
        hdc: HDC,
        old_obj: HGDIOBJ,
        hbmp: HBITMAP,
    }
    impl Drop for DibGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.old_obj.is_invalid() {
                    let _ = SelectObject(self.hdc, self.old_obj);
                }
                if !self.hbmp.is_invalid() {
                    let _ = DeleteObject(HGDIOBJ(self.hbmp.0));
                }
            }
        }
    }

    let width = bounds.width;
    let height = bounds.height;

    unsafe {
        let hdc_screen = GetDC(HWND::default());
        if hdc_screen.is_invalid() {
            return Err("GetDC(NULL) failed".to_string());
        }
        let _screen_guard = ScreenDcGuard(HWND::default(), hdc_screen);

        let hdc_mem = CreateCompatibleDC(hdc_screen);
        if hdc_mem.is_invalid() {
            return Err("CreateCompatibleDC failed".to_string());
        }
        let _mem_guard = MemDcGuard(hdc_mem);

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                biHeight: -(height as i32), // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut bits_ptr: *mut c_void = std::ptr::null_mut();
        let hbmp = CreateDIBSection(
            hdc_mem,
            &bmi,
            DIB_RGB_COLORS,
            &mut bits_ptr,
            None,
            0,
        )
        .map_err(|e| format!("CreateDIBSection failed: {e}"))?;

        if hbmp.is_invalid() || bits_ptr.is_null() {
            return Err("CreateDIBSection returned null bitmap buffer".to_string());
        }

        let old_obj = SelectObject(hdc_mem, HGDIOBJ(hbmp.0));
        let _dib_guard = DibGuard {
            hdc: hdc_mem,
            old_obj,
            hbmp,
        };

        // PW_RENDERFULLCONTENT = 2 captures WinForms, DWM/DirectComposition, and GDI cleanly.
        let pw_captured = target_hwnd
            .is_some_and(|hwnd| PrintWindow(hwnd, hdc_mem, PRINT_WINDOW_FLAGS(2)).as_bool());
        let captured = pw_captured
            || BitBlt(
                hdc_mem,
                0,
                0,
                width as i32,
                height as i32,
                hdc_screen,
                bounds.x,
                bounds.y,
                SRCCOPY | CAPTUREBLT,
            )
            .is_ok();

        if !captured {
            return Err("PrintWindow/BitBlt failed to capture window pixels".to_string());
        }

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
        Ok(rgba)
    }
}

#[cfg(windows)]
fn capture_windows_impl(
    req: &CaptureRequest,
    redaction: &RedactionRegistry,
) -> Result<CaptureScreenshotResult, String> {
    let (target_hwnd, bounds) = resolve_capture_target(req)?;
    let width = bounds.width;
    let height = bounds.height;
    let rgba = capture_rgba_pixels(target_hwnd, bounds)?;
    let raw_png = encode_rgba_to_png(&rgba, width, height)?;

    // Gather ALL tracked secret field bounding boxes + caller-supplied boxes.
    let mut all_boxes: Vec<RedactionBoxDto> = if let Some(hwnd) = target_hwnd {
        redaction.tracked_boxes_for_window(hwnd.0 as isize)
    } else {
        redaction.tracked_boxes_for_desktop((bounds.x, bounds.y))
    };

    let (offset_x, offset_y) = if req.coordinate_space_screen {
        (bounds.x, bounds.y)
    } else {
        (0, 0)
    };
    for extra in &req.extra_redact_boxes {
        let dto = extra.to_dto(offset_x, offset_y);
        if dto.width > 0 && dto.height > 0 {
            all_boxes.push(dto);
        }
    }

    let final_png = apply_png_redaction(&raw_png, &all_boxes)?;

    if let Some(ref path_str) = req.output_path {
        let path = Path::new(path_str);
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create output directory: {e}"))?;
        }
        std::fs::write(path, &final_png)
            .map_err(|e| format!("Failed to write redacted PNG to '{path_str}': {e}"))?;
    }

    let png_base64 = if req.include_base64 {
        base64::engine::general_purpose::STANDARD.encode(&final_png)
    } else {
        String::new()
    };

    Ok(CaptureScreenshotResult {
        ok: true,
        hwnd: target_hwnd.map(|h| h.0 as isize),
        width,
        height,
        window_bounds: bounds,
        redacted_box_count: all_boxes.len(),
        redacted_boxes: all_boxes,
        png_base64,
        mime_type: "image/png".to_string(),
        output_path: req.output_path.clone(),
        timestamp: utc_timestamp_iso8601(),
    })
}

/// Formats current UTC time as ISO-8601 (`YYYY-MM-DDTHH:MM:SS.mmmZ`) with zero external deps.
pub fn utc_timestamp_iso8601() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm (Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_rgba_to_valid_png_and_decodes_pixels() {
        let mut rgba = vec![0u8; 4 * 4 * 4];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = 200;
            px[1] = 100;
            px[2] = 50;
            px[3] = 255;
        }
        let png_bytes = encode_rgba_to_png(&rgba, 4, 4).unwrap();
        assert_eq!(&png_bytes[..8], b"\x89PNG\r\n\x1a\n");

        let decoder = png::Decoder::new(std::io::Cursor::new(&png_bytes));
        let mut reader = decoder.read_info().unwrap();
        let mut decoded = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut decoded).unwrap();
        assert_eq!(info.width, 4);
        assert_eq!(info.height, 4);
        assert_eq!(&decoded[0..4], &[200, 100, 50, 255]);
    }

    #[test]
    fn tracks_window_relative_secret_bboxes() {
        let reg = RedactionRegistry::new();
        reg.register_secret_bbox(
            0x1234,
            BoundingBox::new(150, 240, 200, 28),
            (100, 200),
            "vault:desktop_canary",
        );
        let boxes = reg.tracked_boxes_for_window(0x1234);
        assert_eq!(boxes.len(), 1);
        assert_eq!(boxes[0].x, 50);
        assert_eq!(boxes[0].y, 40);
        assert_eq!(boxes[0].width, 200);
        assert_eq!(boxes[0].height, 28);
        assert_eq!(boxes[0].label.as_deref(), Some("vault:desktop_canary"));
    }

    #[test]
    fn formats_iso8601_utc_timestamp() {
        let ts = utc_timestamp_iso8601();
        assert!(ts.ends_with('Z'));
        assert_eq!(ts.len(), 24);
        assert_eq!(&ts[4..5], "-");
        assert_eq!(&ts[10..11], "T");
    }

    #[test]
    fn redacts_secret_text_and_png_bboxes_to_solid_black() {
        let reg = RedactionRegistry::new();
        reg.register_secret(
            "desktop_canary",
            Zeroizing::new("Karta$ecret!987".to_string()),
        );

        let (scrubbed, count) = reg.redact_text("raw=Karta$ecret!987 url=Karta%24ecret%21987");
        assert_eq!(count, 2);
        assert!(!scrubbed.contains("Karta$ecret!987"));
        assert!(!scrubbed.contains("Karta%24ecret%21987"));
        assert_eq!(scrubbed, "raw=[vault:desktop_canary] url=[vault:desktop_canary]");

        // White 32x32 image -> blackout [8..20, 8..20] -> verify inside=(0,0,0,255), corner=(255,255,255,255).
        let rgba = vec![255u8; 32 * 32 * 4];
        let raw_png = encode_rgba_to_png(&rgba, 32, 32).unwrap();
        let redacted_png = apply_png_redaction(
            &raw_png,
            &[RedactionBoxDto {
                x: 8,
                y: 8,
                width: 12,
                height: 12,
                padding: Some(0),
                label: Some("vault:desktop_canary".to_string()),
            }],
        )
        .unwrap();

        let decoder = png::Decoder::new(std::io::Cursor::new(&redacted_png));
        let mut reader = decoder.read_info().unwrap();
        let mut decoded = vec![0u8; reader.output_buffer_size()];
        reader.next_frame(&mut decoded).unwrap();

        let px = |x: usize, y: usize| -> [u8; 4] {
            let idx = (y * 32 + x) * 4;
            [decoded[idx], decoded[idx + 1], decoded[idx + 2], decoded[idx + 3]]
        };
        assert_eq!(px(0, 0), [255, 255, 255, 255]);
        assert_eq!(px(8, 8), [0, 0, 0, 255]);
        assert_eq!(px(14, 14), [0, 0, 0, 255]);
        assert_eq!(px(19, 19), [0, 0, 0, 255]);
        assert_eq!(px(25, 25), [255, 255, 255, 255]);
    }
}
