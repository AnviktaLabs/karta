//! Native Windows `.gguf` file picker (zero licence checkbox gate, §11 #5)
//! and safe `https://`-only external licence URL launcher.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PickedGgufFile {
    pub file_path: String,
    pub file_name: String,
    pub size_bytes: u64,
    /// §Decisions / §11 #5: user-supplied GGUFs already on disk require NO licence checkbox gate.
    pub license_gate_bypassed: bool,
}

/// Validates an external URL strictly to `https://` with no control characters.
pub fn validate_external_https_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") || trimmed.len() <= "https://".len() {
        return Err("Only https:// external links may be opened".to_string());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '"' || c == '\'' || c == '<' || c == '>')
    {
        return Err("External URL contains disallowed characters".to_string());
    }
    Ok(trimmed.to_string())
}

/// Validates a selected `.gguf` file path on disk and extracts metadata.
pub fn inspect_local_gguf_file(path: &Path) -> Result<PickedGgufFile, String> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase());
    if ext.as_deref() != Some("gguf") {
        return Err("Selected file must have a .gguf extension".to_string());
    }
    let meta = std::fs::metadata(path).map_err(|e| format!("Cannot read GGUF file: {e}"))?;
    if !meta.is_file() {
        return Err("Selected GGUF path is not a regular file".to_string());
    }
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "Invalid GGUF filename".to_string())?
        .to_string();
    Ok(PickedGgufFile {
        file_path: path.to_string_lossy().to_string(),
        file_name,
        size_bytes: meta.len(),
        license_gate_bypassed: true,
    })
}

/// Opens the native Windows file chooser filtered to `*.gguf` files.
#[cfg(windows)]
pub fn pick_gguf_dialog() -> Result<Option<PickedGgufFile>, String> {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::UI::Controls::Dialogs::{
        GetOpenFileNameW, OFN_FILEMUSTEXIST, OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST, OPENFILENAMEW,
    };

    let mut file_buf = vec![0u16; 32_768];
    // Double-NUL terminated filter: "GGUF Models (*.gguf)\0*.gguf\0All Files (*.*)\0*.*\0\0"
    let filter: Vec<u16> = "GGUF Model Weights (*.gguf)\0*.gguf\0All Files (*.*)\0*.*\0\0"
        .encode_utf16()
        .collect();
    let title: Vec<u16> = "Select local GGUF model (no licence gate)\0"
        .encode_utf16()
        .collect();

    let mut ofn = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        lpstrFilter: PCWSTR(filter.as_ptr()),
        nFilterIndex: 1,
        lpstrFile: PWSTR(file_buf.as_mut_ptr()),
        nMaxFile: file_buf.len() as u32,
        lpstrTitle: PCWSTR(title.as_ptr()),
        Flags: OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
        ..Default::default()
    };

    let accepted = unsafe { GetOpenFileNameW(&mut ofn).as_bool() };
    if !accepted {
        return Ok(None);
    }

    let nul_pos = file_buf
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(file_buf.len());
    let chosen = String::from_utf16(&file_buf[..nul_pos])
        .map_err(|e| format!("Invalid UTF-16 path from file dialog: {e}"))?;
    if chosen.trim().is_empty() {
        return Ok(None);
    }
    inspect_local_gguf_file(Path::new(&chosen)).map(Some)
}

#[cfg(not(windows))]
pub fn pick_gguf_dialog() -> Result<Option<PickedGgufFile>, String> {
    Err("Native Windows file dialog is only available on Windows".to_string())
}

/// Safely launches a strictly validated `https://` URL in the system default browser.
#[cfg(windows)]
pub fn open_external_https_url(url: &str) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let validated = validate_external_https_url(url)?;
    let verb: Vec<u16> = "open\0".encode_utf16().collect();
    let target: Vec<u16> = validated.encode_utf16().chain(std::iter::once(0)).collect();

    let hinst = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(target.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (hinst.0 as isize) <= 32 {
        return Err(format!(
            "Failed to open browser URL (ShellExecuteW code {})",
            hinst.0 as isize
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn open_external_https_url(url: &str) -> Result<(), String> {
    let _ = validate_external_https_url(url)?;
    Err("ShellExecuteW is only available on Windows".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_https_external_links_strictly() {
        assert!(validate_external_https_url("https://www.liquid.ai/lfm-license").is_ok());
        assert!(validate_external_https_url("https://www.apache.org/licenses/LICENSE-2.0").is_ok());
        assert!(validate_external_https_url("http://example.com").is_err());
        assert!(validate_external_https_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_external_https_url("javascript:alert(1)").is_err());
        assert!(validate_external_https_url("https://example.com/foo bar").is_err());
    }

    #[test]
    fn inspects_gguf_without_licence_gate() {
        let dir = std::env::temp_dir().join(format!("karta-gguf-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let gguf = dir.join("custom-local.gguf");
        std::fs::write(&gguf, b"GGUF\x03\x00\x00\x00").expect("write");

        let info = inspect_local_gguf_file(&gguf).expect("inspect gguf");
        assert_eq!(info.file_name, "custom-local.gguf");
        assert_eq!(info.size_bytes, 8);
        assert!(info.license_gate_bypassed);

        let wrong = dir.join("not-a-model.txt");
        std::fs::write(&wrong, b"hello").expect("write txt");
        assert!(inspect_local_gguf_file(&wrong).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
