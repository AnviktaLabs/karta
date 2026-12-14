//! Windows Credential Manager + DPAPI Vault with Rust-enforced Domain/App Binding (§5.2).
//!
//! - Secrets and API keys are encrypted with Windows DPAPI (`CryptProtectData` /
//!   `CryptUnprotectData`, `CRYPTPROTECT_UI_FORBIDDEN`, current-user scope) using
//!   optional entropy bound to `(namespace, key, kind, allowed_targets)` and stored
//!   in Windows Credential Manager (`CredWriteW` / `CredReadW` / `CredDeleteW` /
//!   `CredEnumerateW`).
//! - `resolve_for_target` enforces strict origin/scheme/hostname/port/wildcard or
//!   `app:<exe>` allowlists INSIDE Rust before ever decrypting a secret.
//! - Sensitive plaintext buffers are wrapped in `zeroize::Zeroizing` and never
//!   appear in `Debug`, `Display`, `Error`, or `list_entries` outputs.

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fmt;
use std::net::IpAddr;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;
use zeroize::{Zeroize, Zeroizing};

/// Default Windows Credential Manager target prefix for production Karta vault entries.
/// Tests MUST pass an isolated namespace (e.g. `"karta-test-<uuid>/vault/"`) and clean up on drop.
pub const DEFAULT_NAMESPACE: &str = "karta/vault/";

const API_KEY_SUBPREFIX: &str = "api-key/";
const CRED_MAX_BLOB_BYTES: usize = 2560;
const VAULT_ENVELOPE_VERSION: u8 = 1;

/// Known multi-label public suffixes (eTLD) that MUST NOT be used as bare wildcard roots
/// (e.g. `*.co.in`, `*.gov.in`, `*.co.uk`).
const MULTI_LABEL_PUBLIC_SUFFIXES: &[&str] = &[
    "co.in",
    "gov.in",
    "nic.in",
    "ac.in",
    "edu.in",
    "res.in",
    "ernet.in",
    "org.in",
    "net.in",
    "firm.in",
    "gen.in",
    "ind.in",
    "co.uk",
    "org.uk",
    "gov.uk",
    "ac.uk",
    "me.uk",
    "net.uk",
    "com.au",
    "net.au",
    "org.au",
    "gov.au",
    "edu.au",
    "co.jp",
    "ne.jp",
    "or.jp",
    "go.jp",
    "ac.jp",
    "com.br",
    "gov.br",
    "org.br",
    "com.cn",
    "gov.cn",
    "org.cn",
    "com.sg",
    "gov.sg",
    "com.hk",
    "co.nz",
    "co.za",
    "com.mx",
    "co.kr",
    "com.tw",
    "com.tr",
    "com.sa",
    "co.id",
    "com.my",
    "com.ph",
    "com.pk",
    "com.bd",
    "com.np",
    "lk.gov",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultEntryKind {
    Secret,
    ApiKey,
}

impl VaultEntryKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            VaultEntryKind::Secret => "secret",
            VaultEntryKind::ApiKey => "api_key",
        }
    }
}

/// Non-sensitive metadata for a stored vault entry. NEVER contains secret values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultEntryMeta {
    pub key: String,
    pub kind: VaultEntryKind,
    pub allowed_targets: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
    pub namespace: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultFailureReason {
    NotFound,
    TargetNotAllowed,
    InvalidTarget,
    InvalidBinding,
    VaultUnavailable,
    DecryptionFailed,
}

impl VaultFailureReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            VaultFailureReason::NotFound => "not_found",
            VaultFailureReason::TargetNotAllowed => "target_not_allowed",
            VaultFailureReason::InvalidTarget => "invalid_target",
            VaultFailureReason::InvalidBinding => "invalid_binding",
            VaultFailureReason::VaultUnavailable => "vault_unavailable",
            VaultFailureReason::DecryptionFailed => "decryption_failed",
        }
    }
}

/// Resolved secret wrapped in `Zeroizing<String>`. `Debug` never prints the plaintext secret.
pub struct ResolvedSecret {
    pub key: String,
    pub target: String,
    pub matched_binding: String,
    pub value: Zeroizing<String>,
}

impl fmt::Debug for ResolvedSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedSecret")
            .field("key", &self.key)
            .field("target", &self.target)
            .field("matched_binding", &self.matched_binding)
            .field("value", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug)]
pub enum VaultResolutionOutcome {
    Allowed(ResolvedSecret),
    Denied {
        key: String,
        target: String,
        reason: VaultFailureReason,
        error: String,
    },
}

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("Windows Credential Manager / DPAPI vault is only supported on Windows")]
    UnsupportedPlatform,
    #[error("invalid vault namespace: {0}")]
    InvalidNamespace(String),
    #[error("invalid vault key name: {0}")]
    InvalidKey(String),
    #[error("secret value must not be empty")]
    EmptySecret,
    #[error("invalid allowed target binding: {0}")]
    InvalidBinding(String),
    #[error("invalid target: {0}")]
    InvalidTarget(String),
    #[error("vault payload exceeds Windows Credential Manager maximum size ({size} > {max} bytes)")]
    PayloadTooLarge { size: usize, max: usize },
    #[error("refusing to purge the default production vault namespace '{DEFAULT_NAMESPACE}'")]
    RefusePurgeDefaultNamespace,
    #[error("vault entry serialization/envelope error: {0}")]
    CorruptEntry(String),
    #[error("DPAPI error in '{api}' (code {code}): {message}")]
    Dpapi {
        api: &'static str,
        code: u32,
        message: String,
    },
    #[error("Windows Credential Manager error in '{api}' (code {code}): {message}")]
    CredentialManager {
        api: &'static str,
        code: u32,
        message: String,
    },
}

#[derive(Serialize, Deserialize)]
struct StoredVaultEnvelope {
    v: u8,
    kind: VaultEntryKind,
    allowed_targets: Vec<String>,
    created_at: String,
    updated_at: String,
    dpapi_b64: String,
}

fn vault_template_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\{\{\s*vault:([a-zA-Z0-9_.-]{1,128})\s*\}\}")
            .expect("valid vault template regex")
    })
}

/// Safely extracts unique vault key names referenced via `{{vault:<key>}}` tokens in `input`.
pub fn parse_vault_templates(input: &str) -> Vec<String> {
    if input.is_empty() {
        return Vec::new();
    }
    let mut keys = Vec::new();
    let mut seen = HashSet::new();
    for caps in vault_template_regex().captures_iter(input) {
        if let Some(m) = caps.get(1) {
            let key = m.as_str();
            if validate_key_name(key).is_ok() && seen.insert(key.to_string()) {
                keys.push(key.to_string());
            }
        }
    }
    keys
}

/// Returns `true` if `input` contains at least one valid `{{vault:<key>}}` token.
pub fn contains_vault_template(input: &str) -> bool {
    vault_template_regex().is_match(input)
}

/// Validates and normalizes a vault namespace prefix (ensuring trailing `/`).
pub fn normalize_namespace(namespace: Option<&str>) -> Result<String, VaultError> {
    let raw = match namespace {
        Some(ns) if !ns.trim().is_empty() => ns.trim(),
        _ => return Ok(DEFAULT_NAMESPACE.to_string()),
    };
    if raw.len() > 160
        || raw.contains('*')
        || raw.contains('?')
        || raw.contains('\0')
        || raw.contains('\\')
        || raw.contains("..")
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(VaultError::InvalidNamespace(format!(
            "namespace '{raw}' contains forbidden characters or exceeds length limit"
        )));
    }
    if !raw
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'))
    {
        return Err(VaultError::InvalidNamespace(format!(
            "namespace '{raw}' may only contain ASCII alphanumerics and '/-_.'"
        )));
    }
    let mut normalized = raw.trim_start_matches('/').to_string();
    if normalized.is_empty() {
        return Err(VaultError::InvalidNamespace(
            "namespace must not be empty".to_string(),
        ));
    }
    if !normalized.ends_with('/') {
        normalized.push('/');
    }
    Ok(normalized)
}

/// Validates a vault secret key or API provider identifier.
pub fn validate_key_name(key: &str) -> Result<String, VaultError> {
    let trimmed = key.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(VaultError::InvalidKey(
            "key must be 1..=128 ASCII characters".to_string(),
        ));
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains("..") {
        return Err(VaultError::InvalidKey(format!(
            "key '{trimmed}' must not contain '..'"
        )));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return Err(VaultError::InvalidKey(format!(
            "key '{trimmed}' may only contain [a-zA-Z0-9_.-]"
        )));
    }
    Ok(trimmed.to_string())
}

fn secret_cred_target(namespace: &str, key: &str) -> String {
    format!("{namespace}{key}")
}

fn api_key_cred_target(namespace: &str, provider: &str) -> String {
    format!("{namespace}{API_KEY_SUBPREFIX}{}", provider.to_ascii_lowercase())
}

fn build_dpapi_entropy(
    namespace: &str,
    cred_target: &str,
    kind: VaultEntryKind,
    allowed_targets: &[String],
) -> Vec<u8> {
    let mut s = format!(
        "karta-vault-v{VAULT_ENVELOPE_VERSION}\0{namespace}\0{cred_target}\0{}\0",
        kind.as_str()
    );
    for (idx, t) in allowed_targets.iter().enumerate() {
        if idx > 0 {
            s.push('\x1f');
        }
        s.push_str(t);
    }
    s.into_bytes()
}

fn now_iso8601_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil_from_days algorithm (days since 1970-01-01 UTC).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

// ============================================================================
// Strict Domain / Origin / App Target Binding Parser & Matcher (§5.2)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedPattern {
    App {
        exe_lower: String,
    },
    Web {
        /// `Some("http"|"https")` when pattern specified an explicit scheme, else `None`.
        scheme: Option<String>,
        wildcard_subdomains: bool,
        host: String,
        port: Option<u16>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedTarget {
    App {
        exe_lower: String,
    },
    Web {
        scheme: String,
        host: String,
        effective_port: u16,
    },
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    if h == "localhost" || h == "::1" || h == "127.0.0.1" {
        return true;
    }
    if let Ok(ip) = h.parse::<IpAddr>() {
        return ip.is_loopback();
    }
    false
}

fn is_ip_literal(host: &str) -> bool {
    host.parse::<IpAddr>().is_ok()
}

fn validate_dns_label(label: &str) -> bool {
    if label.is_empty() || label.len() > 63 {
        return false;
    }
    if label.starts_with('-') || label.ends_with('-') {
        return false;
    }
    label
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn validate_hostname_syntax(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if is_ip_literal(host) {
        return true;
    }
    host.split('.').all(validate_dns_label)
}

fn parse_bracketed_ipv6(authority: &str) -> Result<(String, Option<u16>), String> {
    let close = authority
        .find(']')
        .ok_or_else(|| "unclosed IPv6 bracket".to_string())?;
    let ipv6 = &authority[1..close];
    if ipv6.parse::<std::net::Ipv6Addr>().is_err() {
        return Err(format!("invalid IPv6 literal '[{ipv6}]'"));
    }
    let rest = &authority[close + 1..];
    if rest.is_empty() {
        return Ok((ipv6.to_ascii_lowercase(), None));
    }
    let Some(port_str) = rest.strip_prefix(':') else {
        return Err(format!("unexpected trailing characters '{rest}' after IPv6 host"));
    };
    let p = port_str
        .parse::<u16>()
        .map_err(|_| format!("invalid port '{port_str}'"))?;
    if p == 0 {
        return Err("port 0 is forbidden".to_string());
    }
    Ok((ipv6.to_ascii_lowercase(), Some(p)))
}

fn parse_host_and_optional_port(authority: &str) -> Result<(String, Option<u16>), String> {
    if authority.is_empty() {
        return Err("empty authority/host".to_string());
    }
    if authority.contains('@') {
        return Err("userinfo ('@') is forbidden in vault target bindings".to_string());
    }
    if authority.starts_with('[') {
        return parse_bracketed_ipv6(authority);
    }

    let colon_count = authority.bytes().filter(|&b| b == b':').count();
    if colon_count > 1 {
        return Err("bare IPv6 literals must be bracketed (e.g. '[::1]:8080')".to_string());
    }
    let Some((host_part, port_str)) = authority.split_once(':') else {
        return Ok((authority.trim_end_matches('.').to_ascii_lowercase(), None));
    };
    if host_part.is_empty() {
        return Err("missing hostname before port".to_string());
    }
    let p = port_str
        .parse::<u16>()
        .map_err(|_| format!("invalid port '{port_str}'"))?;
    if p == 0 {
        return Err("port 0 is forbidden".to_string());
    }
    Ok((host_part.trim_end_matches('.').to_ascii_lowercase(), Some(p)))
}

fn parse_app_binding(trimmed: &str, raw: &str) -> Result<(ParsedPattern, String), VaultError> {
    let exe = trimmed[4..].trim();
    if exe.is_empty() || exe.len() > 128 {
        return Err(VaultError::InvalidBinding(format!(
            "invalid app binding '{raw}': executable name must be 1..=128 chars"
        )));
    }
    if exe.contains('*')
        || exe.contains('?')
        || exe.contains('/')
        || exe.contains('\\')
        || exe.contains(':')
        || exe.contains("..")
        || !exe
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return Err(VaultError::InvalidBinding(format!(
            "invalid app binding '{raw}': wildcards, paths, and special chars are forbidden"
        )));
    }
    let exe_lower = exe.to_ascii_lowercase();
    let canonical = format!("app:{exe_lower}");
    Ok((ParsedPattern::App { exe_lower }, canonical))
}

fn parse_host_pattern(raw_host: String, raw: &str) -> Result<(bool, String), VaultError> {
    if let Some(base) = raw_host.strip_prefix("*.") {
        if base.is_empty() || base.contains('*') {
            return Err(VaultError::InvalidBinding(format!(
                "malformed wildcard domain '{raw}'"
            )));
        }
        if is_ip_literal(base) || is_loopback_host(base) {
            return Err(VaultError::InvalidBinding(format!(
                "wildcards are forbidden on IP addresses or localhost ('{raw}')"
            )));
        }
        if base.split('.').count() < 2 {
            return Err(VaultError::InvalidBinding(format!(
                "over-broad wildcard binding '{raw}' refused: must include a registrable domain (e.g. '*.irctc.co.in')"
            )));
        }
        if MULTI_LABEL_PUBLIC_SUFFIXES.contains(&base) {
            return Err(VaultError::InvalidBinding(format!(
                "over-broad public-suffix wildcard binding '{raw}' refused"
            )));
        }
        if !validate_hostname_syntax(base) {
            return Err(VaultError::InvalidBinding(format!(
                "invalid hostname syntax in wildcard binding '{raw}'"
            )));
        }
        return Ok((true, base.to_string()));
    }

    if raw_host.contains('*') {
        return Err(VaultError::InvalidBinding(format!(
            "unsupported wildcard placement in binding '{raw}'"
        )));
    }
    if !validate_hostname_syntax(&raw_host) {
        return Err(VaultError::InvalidBinding(format!(
            "invalid hostname syntax in binding '{raw}'"
        )));
    }
    // Require either loopback/IP or a multi-label domain.
    if !is_ip_literal(&raw_host) && !is_loopback_host(&raw_host) && !raw_host.contains('.') {
        return Err(VaultError::InvalidBinding(format!(
            "single-label non-loopback domain '{raw}' is not allowed"
        )));
    }
    Ok((false, raw_host))
}

fn parse_pattern(raw: &str) -> Result<(ParsedPattern, String), VaultError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(VaultError::InvalidBinding(
            "binding pattern must be non-empty without whitespace or control characters"
                .to_string(),
        ));
    }

    if trimmed.len() >= 4 && trimmed[..4].eq_ignore_ascii_case("app:") {
        return parse_app_binding(trimmed, raw);
    }

    let (scheme, remainder) = if let Some(idx) = trimmed.find("://") {
        let sch = trimmed[..idx].to_ascii_lowercase();
        if sch != "http" && sch != "https" {
            return Err(VaultError::InvalidBinding(format!(
                "unsupported scheme '{sch}' in binding '{raw}': only http and https are allowed"
            )));
        }
        (Some(sch), &trimmed[idx + 3..])
    } else {
        // Reject other schemes like `file:...`, `javascript:...`, `data:...`.
        if let Some(colon_idx) = trimmed.find(':') {
            let before = &trimmed[..colon_idx];
            let after = &trimmed[colon_idx + 1..];
            if !trimmed.starts_with('[') && !after.chars().all(|c| c.is_ascii_digit()) {
                return Err(VaultError::InvalidBinding(format!(
                    "unsupported scheme or malformed host:port in binding '{raw}'"
                )));
            }
            if before.is_empty() {
                return Err(VaultError::InvalidBinding(format!(
                    "missing host in binding '{raw}'"
                )));
            }
        }
        (None, trimmed)
    };

    // Disallow path, query, or fragment (tolerate a single trailing '/' on origin URLs).
    let authority = remainder.strip_suffix('/').unwrap_or(remainder);
    if authority.contains('/') || authority.contains('?') || authority.contains('#') {
        return Err(VaultError::InvalidBinding(format!(
            "binding '{raw}' must be an origin/domain only (no path, query, or fragment)"
        )));
    }

    let (raw_host, port) =
        parse_host_and_optional_port(authority).map_err(VaultError::InvalidBinding)?;
    let (wildcard_subdomains, host) = parse_host_pattern(raw_host, raw)?;

    let host_formatted = if host.contains(':') {
        format!("[{host}]")
    } else if wildcard_subdomains {
        format!("*.{host}")
    } else {
        host.clone()
    };

    let mut canonical = String::new();
    if let Some(ref s) = scheme {
        canonical.push_str(s);
        canonical.push_str("://");
    }
    canonical.push_str(&host_formatted);
    if let Some(p) = port {
        canonical.push(':');
        canonical.push_str(&p.to_string());
    }

    Ok((
        ParsedPattern::Web {
            scheme,
            wildcard_subdomains,
            host,
            port,
        },
        canonical,
    ))
}

fn parse_runtime_target(raw: &str) -> Result<ParsedTarget, VaultError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(VaultError::InvalidTarget(
            "target must be non-empty without whitespace or control characters".to_string(),
        ));
    }

    if trimmed.len() >= 4 && trimmed[..4].eq_ignore_ascii_case("app:") {
        let exe = trimmed[4..].trim();
        if exe.is_empty()
            || exe.contains('*')
            || exe.contains('/')
            || exe.contains('\\')
            || exe.contains("..")
            || !exe
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        {
            return Err(VaultError::InvalidTarget(format!(
                "invalid app target '{raw}'"
            )));
        }
        return Ok(ParsedTarget::App {
            exe_lower: exe.to_ascii_lowercase(),
        });
    }

    let idx = trimmed.find("://").ok_or_else(|| {
        VaultError::InvalidTarget(format!(
            "web target '{raw}' must include an explicit http:// or https:// scheme (or use 'app:<exe>')"
        ))
    })?;
    let scheme = trimmed[..idx].to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(VaultError::InvalidTarget(format!(
            "forbidden target scheme '{scheme}' in '{raw}': only http and https are permitted"
        )));
    }
    let after_scheme = &trimmed[idx + 3..];
    let authority_end = after_scheme
        .find(|c| matches!(c, '/' | '?' | '#'))
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    let (host, explicit_port) =
        parse_host_and_optional_port(authority).map_err(VaultError::InvalidTarget)?;

    if !validate_hostname_syntax(&host) {
        return Err(VaultError::InvalidTarget(format!(
            "invalid hostname '{host}' in target '{raw}'"
        )));
    }

    let default_port = if scheme == "https" { 443 } else { 80 };
    let effective_port = explicit_port.unwrap_or(default_port);

    Ok(ParsedTarget::Web {
        scheme,
        host,
        effective_port,
    })
}

/// Validates and canonicalizes a single target binding pattern.
pub fn validate_target_pattern(raw: &str) -> Result<String, VaultError> {
    let (_, canonical) = parse_pattern(raw)?;
    Ok(canonical)
}

/// Checks whether a runtime `target` (e.g. `"https://www.irctc.co.in/nget"` or `"app:notepad.exe"`)
/// strictly satisfies a binding `pattern` (e.g. `"*.irctc.co.in"`, `"127.0.0.1:12345"`, `"app:notepad.exe"`).
pub fn target_matches_pattern(target: &str, pattern: &str) -> Result<bool, VaultError> {
    let parsed_target = parse_runtime_target(target)?;
    let (parsed_pattern, _) = parse_pattern(pattern)?;

    match (parsed_target, parsed_pattern) {
        (
            ParsedTarget::App {
                exe_lower: target_exe,
            },
            ParsedPattern::App {
                exe_lower: pat_exe,
            },
        ) => Ok(target_exe == pat_exe),

        (
            ParsedTarget::Web {
                scheme: t_scheme,
                host: t_host,
                effective_port: t_port,
            },
            ParsedPattern::Web {
                scheme: p_scheme,
                wildcard_subdomains,
                host: p_host,
                port: p_port,
            },
        ) => {
            // Scheme check:
            // - Explicit scheme in pattern must match exactly.
            // - Implicit scheme on non-loopback domains requires HTTPS (prevents HTTP downgrade).
            // - Implicit scheme on loopback (127.0.0.1 / localhost / ::1) allows http or https.
            match p_scheme {
                Some(ref required_scheme) if &t_scheme != required_scheme => return Ok(false),
                None if !is_loopback_host(&p_host) && t_scheme != "https" => return Ok(false),
                _ => {}
            }

            let host_matches = if wildcard_subdomains {
                t_host == p_host
                    || (t_host.len() > p_host.len() + 1
                        && t_host.ends_with(&p_host)
                        && t_host.as_bytes()[t_host.len() - p_host.len() - 1] == b'.')
            } else {
                t_host == p_host
            };
            if !host_matches {
                return Ok(false);
            }

            // Port check: explicit port must match; omitted port matches only the scheme's default.
            let expected_port = p_port.unwrap_or(if t_scheme == "https" { 443 } else { 80 });
            Ok(t_port == expected_port)
        }

        // App targets never match web patterns and vice versa.
        _ => Ok(false),
    }
}

// ============================================================================
// Windows DPAPI + Credential Manager Backend
// ============================================================================

#[cfg(windows)]
mod win_vault {
    use crate::pipe_security::to_wide_null;
    use super::*;
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{GetLastError, LocalFree, ERROR_NOT_FOUND, HLOCAL, WIN32_ERROR};
    use windows::Win32::Security::Credentials::{
        CredDeleteW, CredEnumerateW, CredFree, CredReadW, CredWriteW, CREDENTIALW,
        CRED_ENUMERATE_FLAGS, CRED_FLAGS, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    fn last_win32_error() -> WIN32_ERROR {
        unsafe { GetLastError() }
    }

    fn dpapi_err(api: &'static str, code: WIN32_ERROR) -> VaultError {
        VaultError::Dpapi {
            api,
            code: code.0,
            message: windows::core::Error::from(code).message(),
        }
    }

    fn cred_err(api: &'static str, code: WIN32_ERROR) -> VaultError {
        VaultError::CredentialManager {
            api,
            code: code.0,
            message: windows::core::Error::from(code).message(),
        }
    }

    struct CredFreeGuard(*mut c_void);
    impl Drop for CredFreeGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CredFree(self.0);
                }
            }
        }
    }

    pub fn dpapi_encrypt(plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, VaultError> {
        let mut pt_copy = Zeroizing::new(plaintext.to_vec());
        let mut ent_copy = entropy.to_vec();

        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: pt_copy.len() as u32,
            pbData: pt_copy.as_mut_ptr(),
        };
        let entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: ent_copy.len() as u32,
            pbData: ent_copy.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();

        unsafe {
            CryptProtectData(
                &in_blob,
                PCWSTR::null(),
                Some(&entropy_blob),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
            .map_err(|_| dpapi_err("CryptProtectData", last_win32_error()))?;

            if out_blob.pbData.is_null() || out_blob.cbData == 0 {
                return Err(VaultError::Dpapi {
                    api: "CryptProtectData",
                    code: 0,
                    message: "empty ciphertext returned".to_string(),
                });
            }

            let slice = std::slice::from_raw_parts_mut(out_blob.pbData, out_blob.cbData as usize);
            let ciphertext = slice.to_vec();
            slice.zeroize();
            let _ = LocalFree(HLOCAL(out_blob.pbData as *mut c_void));
            Ok(ciphertext)
        }
    }

    pub fn dpapi_decrypt(
        ciphertext: &[u8],
        entropy: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, VaultError> {
        let mut ct_copy = ciphertext.to_vec();
        let mut ent_copy = entropy.to_vec();

        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: ct_copy.len() as u32,
            pbData: ct_copy.as_mut_ptr(),
        };
        let entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: ent_copy.len() as u32,
            pbData: ent_copy.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();

        unsafe {
            CryptUnprotectData(
                &in_blob,
                None,
                Some(&entropy_blob),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
            .map_err(|_| dpapi_err("CryptUnprotectData", last_win32_error()))?;

            if out_blob.pbData.is_null() {
                return Err(VaultError::Dpapi {
                    api: "CryptUnprotectData",
                    code: 0,
                    message: "null plaintext buffer returned".to_string(),
                });
            }

            let slice = std::slice::from_raw_parts_mut(out_blob.pbData, out_blob.cbData as usize);
            let plaintext = Zeroizing::new(slice.to_vec());
            slice.zeroize();
            let _ = LocalFree(HLOCAL(out_blob.pbData as *mut c_void));
            Ok(plaintext)
        }
    }

    pub fn cred_write(target: &str, blob: &[u8]) -> Result<(), VaultError> {
        if blob.len() > CRED_MAX_BLOB_BYTES {
            return Err(VaultError::PayloadTooLarge {
                size: blob.len(),
                max: CRED_MAX_BLOB_BYTES,
            });
        }
        let mut wide_target = to_wide_null(target);
        let mut wide_user = to_wide_null("karta-vault");
        let mut blob_buf = blob.to_vec();

        let cred = CREDENTIALW {
            Flags: CRED_FLAGS(0),
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(wide_target.as_mut_ptr()),
            Comment: PWSTR::null(),
            LastWritten: Default::default(),
            CredentialBlobSize: blob_buf.len() as u32,
            CredentialBlob: blob_buf.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: null_mut(),
            TargetAlias: PWSTR::null(),
            UserName: PWSTR(wide_user.as_mut_ptr()),
        };

        unsafe {
            CredWriteW(&cred, 0).map_err(|_| cred_err("CredWriteW", last_win32_error()))?;
        }
        Ok(())
    }

    pub fn cred_read(target: &str) -> Result<Option<Vec<u8>>, VaultError> {
        let wide_target = to_wide_null(target);
        let mut cred_ptr: *mut CREDENTIALW = null_mut();

        unsafe {
            if CredReadW(PCWSTR(wide_target.as_ptr()), CRED_TYPE_GENERIC, 0, &mut cred_ptr).is_err()
            {
                let err = last_win32_error();
                if err == ERROR_NOT_FOUND {
                    return Ok(None);
                }
                return Err(cred_err("CredReadW", err));
            }
            let _guard = CredFreeGuard(cred_ptr as *mut c_void);
            let cred = &*cred_ptr;
            if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
                return Ok(Some(Vec::new()));
            }
            let bytes =
                std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)
                    .to_vec();
            Ok(Some(bytes))
        }
    }

    pub fn cred_delete(target: &str) -> Result<bool, VaultError> {
        let wide_target = to_wide_null(target);
        unsafe {
            if CredDeleteW(PCWSTR(wide_target.as_ptr()), CRED_TYPE_GENERIC, 0).is_err() {
                let err = last_win32_error();
                if err == ERROR_NOT_FOUND {
                    return Ok(false);
                }
                return Err(cred_err("CredDeleteW", err));
            }
        }
        Ok(true)
    }

    pub fn cred_enumerate(prefix: &str) -> Result<Vec<(String, Vec<u8>)>, VaultError> {
        let filter = format!("{prefix}*");
        let wide_filter = to_wide_null(&filter);
        let mut count: u32 = 0;
        let mut creds_ptr: *mut *mut CREDENTIALW = null_mut();

        unsafe {
            if CredEnumerateW(
                PCWSTR(wide_filter.as_ptr()),
                CRED_ENUMERATE_FLAGS(0),
                &mut count,
                &mut creds_ptr,
            )
            .is_err()
            {
                let err = last_win32_error();
                if err == ERROR_NOT_FOUND {
                    return Ok(Vec::new());
                }
                return Err(cred_err("CredEnumerateW", err));
            }
            let _guard = CredFreeGuard(creds_ptr as *mut c_void);

            let mut out = Vec::with_capacity(count as usize);
            let ptr_slice = std::slice::from_raw_parts(creds_ptr, count as usize);
            for &item_ptr in ptr_slice {
                if item_ptr.is_null() {
                    continue;
                }
                let cred = &*item_ptr;
                if cred.Type != CRED_TYPE_GENERIC || cred.TargetName.0.is_null() {
                    continue;
                }
                let name = match cred.TargetName.to_string() {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                if !name.starts_with(prefix) {
                    continue;
                }
                let blob = if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
                    Vec::new()
                } else {
                    std::slice::from_raw_parts(
                        cred.CredentialBlob,
                        cred.CredentialBlobSize as usize,
                    )
                    .to_vec()
                };
                out.push((name, blob));
            }
            Ok(out)
        }
    }
}

#[cfg(not(windows))]
mod win_vault {
    use super::*;

    pub fn dpapi_encrypt(_plaintext: &[u8], _entropy: &[u8]) -> Result<Vec<u8>, VaultError> {
        Err(VaultError::UnsupportedPlatform)
    }
    pub fn dpapi_decrypt(
        _ciphertext: &[u8],
        _entropy: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, VaultError> {
        Err(VaultError::UnsupportedPlatform)
    }
    pub fn cred_write(_target: &str, _blob: &[u8]) -> Result<(), VaultError> {
        Err(VaultError::UnsupportedPlatform)
    }
    pub fn cred_read(_target: &str) -> Result<Option<Vec<u8>>, VaultError> {
        Err(VaultError::UnsupportedPlatform)
    }
    pub fn cred_delete(_target: &str) -> Result<bool, VaultError> {
        Err(VaultError::UnsupportedPlatform)
    }
    pub fn cred_enumerate(_prefix: &str) -> Result<Vec<(String, Vec<u8>)>, VaultError> {
        Err(VaultError::UnsupportedPlatform)
    }
}

fn parse_envelope(blob: &[u8]) -> Result<StoredVaultEnvelope, VaultError> {
    let env: StoredVaultEnvelope = serde_json::from_slice(blob)
        .map_err(|e| VaultError::CorruptEntry(format!("invalid JSON envelope: {e}")))?;
    if env.v != VAULT_ENVELOPE_VERSION {
        return Err(VaultError::CorruptEntry(format!(
            "unsupported vault envelope version {}",
            env.v
        )));
    }
    Ok(env)
}

fn decrypt_envelope_value(
    namespace: &str,
    cred_target: &str,
    env: &StoredVaultEnvelope,
) -> Result<Zeroizing<String>, VaultError> {
    let ciphertext = BASE64_STANDARD
        .decode(&env.dpapi_b64)
        .map_err(|e| VaultError::CorruptEntry(format!("invalid base64 DPAPI blob: {e}")))?;
    let entropy = build_dpapi_entropy(namespace, cred_target, env.kind, &env.allowed_targets);
    let mut pt_bytes = win_vault::dpapi_decrypt(&ciphertext, &entropy)?;
    let s = String::from_utf8(std::mem::take(&mut *pt_bytes))
        .map_err(|_| VaultError::CorruptEntry("decrypted secret is not valid UTF-8".to_string()))?;
    Ok(Zeroizing::new(s))
}

// ============================================================================
// Public Vault Operations
// ============================================================================

/// Stores a secret encrypted with DPAPI in Windows Credential Manager with an
/// explicit, strictly validated `allowed_targets` domain/origin/app allowlist.
pub fn set_secret(
    namespace: Option<&str>,
    key: &str,
    value: &str,
    allowed_targets: &[String],
) -> Result<VaultEntryMeta, VaultError> {
    let ns = normalize_namespace(namespace)?;
    let safe_key = validate_key_name(key)?;
    if value.is_empty() {
        return Err(VaultError::EmptySecret);
    }
    if allowed_targets.is_empty() {
        return Err(VaultError::InvalidBinding(
            "secret must specify at least one explicit allowed target (domain, origin, or app:<exe>)"
                .to_string(),
        ));
    }

    let mut canonical_targets = Vec::with_capacity(allowed_targets.len());
    let mut seen = HashSet::new();
    for raw in allowed_targets {
        let canon = validate_target_pattern(raw)?;
        if seen.insert(canon.clone()) {
            canonical_targets.push(canon);
        }
    }

    let cred_target = secret_cred_target(&ns, &safe_key);
    let now = now_iso8601_utc();
    let created_at = match win_vault::cred_read(&cred_target)? {
        Some(existing_blob) => parse_envelope(&existing_blob)
            .map(|e| e.created_at)
            .unwrap_or_else(|_| now.clone()),
        None => now.clone(),
    };

    let entropy = build_dpapi_entropy(&ns, &cred_target, VaultEntryKind::Secret, &canonical_targets);
    let ciphertext = win_vault::dpapi_encrypt(value.as_bytes(), &entropy)?;

    let envelope = StoredVaultEnvelope {
        v: VAULT_ENVELOPE_VERSION,
        kind: VaultEntryKind::Secret,
        allowed_targets: canonical_targets.clone(),
        created_at: created_at.clone(),
        updated_at: now.clone(),
        dpapi_b64: BASE64_STANDARD.encode(&ciphertext),
    };
    let blob = serde_json::to_vec(&envelope)
        .map_err(|e| VaultError::CorruptEntry(format!("serialize envelope failed: {e}")))?;
    win_vault::cred_write(&cred_target, &blob)?;

    Ok(VaultEntryMeta {
        key: safe_key,
        kind: VaultEntryKind::Secret,
        allowed_targets: canonical_targets,
        created_at,
        updated_at: now,
        namespace: ns,
    })
}

/// Deletes a secret entry from the vault. Returns `true` if deleted, `false` if not found.
pub fn delete_secret(namespace: Option<&str>, key: &str) -> Result<bool, VaultError> {
    let ns = normalize_namespace(namespace)?;
    let safe_key = validate_key_name(key)?;
    let cred_target = secret_cred_target(&ns, &safe_key);
    win_vault::cred_delete(&cred_target)
}

/// Checks whether a secret entry exists under `key` (does NOT decrypt the value).
pub fn has_key(namespace: Option<&str>, key: &str) -> Result<bool, VaultError> {
    let ns = normalize_namespace(namespace)?;
    let safe_key = validate_key_name(key)?;
    let cred_target = secret_cred_target(&ns, &safe_key);
    Ok(win_vault::cred_read(&cred_target)?.is_some())
}

/// Checks whether an API key entry exists for `provider` (does NOT decrypt the value).
pub fn has_api_key(namespace: Option<&str>, provider: &str) -> Result<bool, VaultError> {
    let ns = normalize_namespace(namespace)?;
    let safe_provider = validate_key_name(provider)?.to_ascii_lowercase();
    let cred_target = api_key_cred_target(&ns, &safe_provider);
    Ok(win_vault::cred_read(&cred_target)?.is_some())
}

/// Lists non-sensitive metadata for all secrets and API keys in the given namespace.
/// NEVER decrypts or returns secret values.
pub fn list_entries(namespace: Option<&str>) -> Result<Vec<VaultEntryMeta>, VaultError> {
    let ns = normalize_namespace(namespace)?;
    let raw_items = win_vault::cred_enumerate(&ns)?;
    let mut entries = Vec::with_capacity(raw_items.len());

    for (target_name, blob) in raw_items {
        let Some(suffix) = target_name.strip_prefix(&ns) else {
            continue;
        };
        let Ok(env) = parse_envelope(&blob) else {
            continue;
        };
        let (key, expected_kind) = if let Some(provider) = suffix.strip_prefix(API_KEY_SUBPREFIX) {
            (provider.to_string(), VaultEntryKind::ApiKey)
        } else {
            (suffix.to_string(), VaultEntryKind::Secret)
        };
        if env.kind != expected_kind {
            continue;
        }
        entries.push(VaultEntryMeta {
            key,
            kind: env.kind,
            allowed_targets: env.allowed_targets,
            created_at: env.created_at,
            updated_at: env.updated_at,
            namespace: ns.clone(),
        });
    }

    entries.sort_by(|a, b| a.kind.as_str().cmp(b.kind.as_str()).then(a.key.cmp(&b.key)));
    Ok(entries)
}

/// Resolves a secret ONLY if `target` strictly matches one of the key's bound `allowed_targets`.
/// Enforced entirely inside Rust before DPAPI decryption.
pub fn resolve_for_target(
    namespace: Option<&str>,
    key: &str,
    target: &str,
) -> VaultResolutionOutcome {
    let denied = |k: String, reason: VaultFailureReason, error: String| VaultResolutionOutcome::Denied {
        key: k,
        target: target.to_string(),
        reason,
        error,
    };

    let ns = match normalize_namespace(namespace) {
        Ok(n) => n,
        Err(e) => return denied(key.to_string(), VaultFailureReason::InvalidBinding, e.to_string()),
    };
    let safe_key = match validate_key_name(key) {
        Ok(k) => k,
        Err(e) => return denied(key.to_string(), VaultFailureReason::InvalidTarget, e.to_string()),
    };

    if let Err(e) = parse_runtime_target(target) {
        return denied(safe_key, VaultFailureReason::InvalidTarget, e.to_string());
    }

    let cred_target = secret_cred_target(&ns, &safe_key);
    let blob = match win_vault::cred_read(&cred_target) {
        Ok(Some(b)) => b,
        Ok(None) => {
            return denied(
                safe_key,
                VaultFailureReason::NotFound,
                format!("Vault key '{key}' does not exist in namespace '{ns}'"),
            );
        }
        Err(e) => return denied(safe_key, VaultFailureReason::VaultUnavailable, e.to_string()),
    };

    let env = match parse_envelope(&blob) {
        Ok(e) => e,
        Err(e) => return denied(safe_key, VaultFailureReason::DecryptionFailed, e.to_string()),
    };

    if env.kind != VaultEntryKind::Secret {
        return denied(
            safe_key,
            VaultFailureReason::TargetNotAllowed,
            format!("Vault key '{key}' is an API key and cannot be resolved for web/app typing"),
        );
    }

    if env.allowed_targets.is_empty() {
        return denied(
            safe_key,
            VaultFailureReason::InvalidBinding,
            format!("Vault key '{key}' has no allowed target bindings; refusing resolution"),
        );
    }

    let mut matched: Option<String> = None;
    for binding in &env.allowed_targets {
        match target_matches_pattern(target, binding) {
            Ok(true) => {
                matched = Some(binding.clone());
                break;
            }
            Ok(false) => {}
            Err(VaultError::InvalidBinding(msg)) => {
                return denied(
                    safe_key,
                    VaultFailureReason::InvalidBinding,
                    format!("Stored binding '{binding}' is invalid: {msg}"),
                );
            }
            Err(e) => return denied(safe_key, VaultFailureReason::InvalidTarget, e.to_string()),
        }
    }

    let Some(matched_binding) = matched else {
        let msg = format!("Vault key '{safe_key}' is not bound to target '{target}'");
        return denied(safe_key, VaultFailureReason::TargetNotAllowed, msg);
    };

    match decrypt_envelope_value(&ns, &cred_target, &env) {
        Ok(value) => VaultResolutionOutcome::Allowed(ResolvedSecret {
            key: safe_key,
            target: target.to_string(),
            matched_binding,
            value,
        }),
        Err(e) => denied(safe_key, VaultFailureReason::DecryptionFailed, e.to_string()),
    }
}

/// Stores an LLM provider API key encrypted with DPAPI in Windows Credential Manager.
/// API keys are strictly isolated from `resolve_for_target` and only retrieved via `get_api_key`.
pub fn set_api_key(
    namespace: Option<&str>,
    provider: &str,
    api_key: &str,
) -> Result<VaultEntryMeta, VaultError> {
    let ns = normalize_namespace(namespace)?;
    let safe_provider = validate_key_name(provider)?.to_ascii_lowercase();
    let trimmed_key = api_key.trim();
    if trimmed_key.is_empty() {
        return Err(VaultError::EmptySecret);
    }

    let cred_target = api_key_cred_target(&ns, &safe_provider);
    let now = now_iso8601_utc();
    let created_at = match win_vault::cred_read(&cred_target)? {
        Some(existing_blob) => parse_envelope(&existing_blob)
            .map(|e| e.created_at)
            .unwrap_or_else(|_| now.clone()),
        None => now.clone(),
    };

    let empty_targets: Vec<String> = Vec::new();
    let entropy = build_dpapi_entropy(&ns, &cred_target, VaultEntryKind::ApiKey, &empty_targets);
    let ciphertext = win_vault::dpapi_encrypt(trimmed_key.as_bytes(), &entropy)?;

    let envelope = StoredVaultEnvelope {
        v: VAULT_ENVELOPE_VERSION,
        kind: VaultEntryKind::ApiKey,
        allowed_targets: empty_targets.clone(),
        created_at: created_at.clone(),
        updated_at: now.clone(),
        dpapi_b64: BASE64_STANDARD.encode(&ciphertext),
    };
    let blob = serde_json::to_vec(&envelope)
        .map_err(|e| VaultError::CorruptEntry(format!("serialize envelope failed: {e}")))?;
    win_vault::cred_write(&cred_target, &blob)?;

    Ok(VaultEntryMeta {
        key: safe_provider,
        kind: VaultEntryKind::ApiKey,
        allowed_targets: empty_targets,
        created_at,
        updated_at: now,
        namespace: ns,
    })
}

/// Retrieves an LLM provider API key stored via `set_api_key`.
pub fn get_api_key(
    namespace: Option<&str>,
    provider: &str,
) -> Result<Option<Zeroizing<String>>, VaultError> {
    let ns = normalize_namespace(namespace)?;
    let safe_provider = validate_key_name(provider)?.to_ascii_lowercase();
    let cred_target = api_key_cred_target(&ns, &safe_provider);
    let Some(blob) = win_vault::cred_read(&cred_target)? else {
        return Ok(None);
    };
    let env = parse_envelope(&blob)?;
    if env.kind != VaultEntryKind::ApiKey {
        return Err(VaultError::CorruptEntry(
            "expected api_key vault entry kind".to_string(),
        ));
    }
    Ok(Some(decrypt_envelope_value(&ns, &cred_target, &env)?))
}

/// Deletes an LLM provider API key. Returns `true` if deleted, `false` if not found.
pub fn delete_api_key(namespace: Option<&str>, provider: &str) -> Result<bool, VaultError> {
    let ns = normalize_namespace(namespace)?;
    let safe_provider = validate_key_name(provider)?.to_ascii_lowercase();
    let cred_target = api_key_cred_target(&ns, &safe_provider);
    win_vault::cred_delete(&cred_target)
}

/// **Rust-only internal helper (intentionally NOT exposed via `#[napi]`):**
/// Allows `karta-native-host.exe` to load a vault secret directly into its in-memory
/// observation redaction table by key name (e.g. `vault.register_redaction_key`)
/// without passing raw secret values over IPC or bypassing target binding for typing.
pub fn read_secret_for_redaction(
    namespace: Option<&str>,
    key: &str,
) -> Result<Option<Zeroizing<String>>, VaultError> {
    let ns = normalize_namespace(namespace)?;
    let safe_key = validate_key_name(key)?;
    let cred_target = secret_cred_target(&ns, &safe_key);
    let Some(blob) = win_vault::cred_read(&cred_target)? else {
        return Ok(None);
    };
    let env = parse_envelope(&blob)?;
    if env.kind != VaultEntryKind::Secret {
        return Ok(None);
    }
    Ok(Some(decrypt_envelope_value(&ns, &cred_target, &env)?))
}

/// Deletes all credentials stored inside a non-default test namespace.
/// Refuses to purge `DEFAULT_NAMESPACE` (`"karta/vault/"`), any parent prefix
/// covering it (e.g. `"karta"` / `"karta/"`), any sub-prefix beneath it
/// (e.g. `"karta/vault/sub"`), or legacy `"karta/api-key/"`.
pub fn purge_namespace(namespace: &str) -> Result<usize, VaultError> {
    let ns = normalize_namespace(Some(namespace))?;
    let ns_lower = ns.to_ascii_lowercase();
    let default_lower = DEFAULT_NAMESPACE.to_ascii_lowercase();
    if default_lower.starts_with(&ns_lower)
        || ns_lower.starts_with(&default_lower)
        || ns_lower.starts_with("karta/api-key/")
    {
        return Err(VaultError::RefusePurgeDefaultNamespace);
    }
    let items = win_vault::cred_enumerate(&ns)?;
    let mut deleted = 0usize;
    for (target_name, _) in items {
        if win_vault::cred_delete(&target_name)? {
            deleted += 1;
        }
    }
    Ok(deleted)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestNamespaceGuard(String);
    impl TestNamespaceGuard {
        fn new() -> Self {
            Self(format!("karta-test-{}/vault/", uuid::Uuid::new_v4()))
        }
        fn as_str(&self) -> &str {
            &self.0
        }
    }
    impl Drop for TestNamespaceGuard {
        fn drop(&mut self) {
            let _ = purge_namespace(&self.0);
        }
    }

    #[test]
    fn parses_vault_templates_safely() {
        assert_eq!(
            parse_vault_templates("user={{vault:irctc_user}} pass={{ vault:irctc.pass-1 }} dup={{vault:irctc_user}}"),
            vec!["irctc_user".to_string(), "irctc.pass-1".to_string()]
        );
        assert!(contains_vault_template("hello {{vault:abc}}"));
        assert!(!contains_vault_template("hello {{notvault:abc}}"));
        assert!(parse_vault_templates("{{vault:../escape}}").is_empty());
    }

    #[test]
    fn validates_and_rejects_overbroad_or_malformed_bindings() {
        // Valid bindings
        assert_eq!(validate_target_pattern("*.irctc.co.in").unwrap(), "*.irctc.co.in");
        assert_eq!(validate_target_pattern("GST.GOV.IN").unwrap(), "gst.gov.in");
        assert_eq!(validate_target_pattern("127.0.0.1:12345").unwrap(), "127.0.0.1:12345");
        assert_eq!(
            validate_target_pattern("https://127.0.0.1:8443/").unwrap(),
            "https://127.0.0.1:8443"
        );
        assert_eq!(
            validate_target_pattern("app:PowerShell.EXE").unwrap(),
            "app:powershell.exe"
        );

        // Over-broad wildcards MUST be refused
        for bad in [
            "*",
            "*.*",
            "*.com",
            "*.in",
            "*.org",
            "*.net",
            "*.gov",
            "*.co.in",
            "*.gov.in",
            "*.nic.in",
            "*.co.uk",
            "*.localhost",
            "*.127.0.0.1",
            "a.*.example.com",
            "app:*",
            "app:*.exe",
            "app:",
            "app:../notepad.exe",
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "data:text/html,hi",
            "https://user:pass@gst.gov.in",
            "https://gst.gov.in/path",
            "intranet",
        ] {
            assert!(
                validate_target_pattern(bad).is_err(),
                "expected pattern '{bad}' to be rejected"
            );
        }
    }

    #[test]
    fn strict_target_matching_rules() {
        // Wildcard subdomain on HTTPS
        assert!(target_matches_pattern("https://www.irctc.co.in/nget", "*.irctc.co.in").unwrap());
        assert!(target_matches_pattern("https://irctc.co.in", "*.irctc.co.in").unwrap());
        assert!(target_matches_pattern("https://login.irctc.co.in:443", "*.irctc.co.in").unwrap());
        // Reject HTTP downgrade, wrong port, suffix trick
        assert!(!target_matches_pattern("http://www.irctc.co.in", "*.irctc.co.in").unwrap());
        assert!(!target_matches_pattern("https://www.irctc.co.in:8443", "*.irctc.co.in").unwrap());
        assert!(!target_matches_pattern("https://evil-irctc.co.in", "*.irctc.co.in").unwrap());
        assert!(!target_matches_pattern("https://irctc.co.in.evil.com", "*.irctc.co.in").unwrap());
        assert!(!target_matches_pattern("app:irctc.exe", "*.irctc.co.in").unwrap());

        // Exact host
        assert!(target_matches_pattern("https://gst.gov.in/login", "gst.gov.in").unwrap());
        assert!(!target_matches_pattern("https://www.gst.gov.in/login", "gst.gov.in").unwrap());

        // Loopback host:port
        assert!(target_matches_pattern("http://127.0.0.1:12345/login", "127.0.0.1:12345").unwrap());
        assert!(target_matches_pattern("https://127.0.0.1:12345", "127.0.0.1:12345").unwrap());
        assert!(!target_matches_pattern("http://127.0.0.1:54321/inject", "127.0.0.1:12345").unwrap());
        assert!(!target_matches_pattern("http://127.0.0.1", "127.0.0.1:12345").unwrap());
        assert!(!target_matches_pattern("http://localhost:12345", "127.0.0.1:12345").unwrap());

        // Explicit scheme
        assert!(target_matches_pattern("http://127.0.0.1:12345", "http://127.0.0.1:12345").unwrap());
        assert!(!target_matches_pattern("https://127.0.0.1:12345", "http://127.0.0.1:12345").unwrap());

        // App targets
        assert!(target_matches_pattern("app:PowerShell.exe", "app:powershell.exe").unwrap());
        assert!(!target_matches_pattern("app:notepad.exe", "app:powershell.exe").unwrap());
        assert!(!target_matches_pattern("https://powershell.exe", "app:powershell.exe").unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn win32_dpapi_and_credential_manager_roundtrip_and_isolation() {
        let ns_guard = TestNamespaceGuard::new();
        let ns = Some(ns_guard.as_str());

        let secret_val = "KartaCanary#9876!India";
        let meta = set_secret(
            ns,
            "irctc_pass",
            secret_val,
            &["*.irctc.co.in".to_string(), "127.0.0.1:18443".to_string()],
        )
        .expect("set_secret should succeed");
        assert_eq!(meta.key, "irctc_pass");
        assert_eq!(meta.kind, VaultEntryKind::Secret);
        assert!(has_key(ns, "irctc_pass").unwrap());

        // Store an API key in the same namespace
        let api_meta = set_api_key(ns, "google", "AIza-TEST-KEY-9999").expect("set_api_key");
        assert_eq!(api_meta.kind, VaultEntryKind::ApiKey);
        assert_eq!(
            get_api_key(ns, "google").unwrap().as_deref().map(String::as_str),
            Some("AIza-TEST-KEY-9999")
        );

        // List entries: metadata only, serialized JSON MUST NOT contain any secret value!
        let entries = list_entries(ns).expect("list_entries");
        assert_eq!(entries.len(), 2);
        let serialized_meta = serde_json::to_string(&entries).unwrap();
        assert!(!serialized_meta.contains(secret_val));
        assert!(!serialized_meta.contains("AIza-TEST-KEY-9999"));

        // Bound origins succeed
        match resolve_for_target(ns, "irctc_pass", "https://www.irctc.co.in/nget") {
            VaultResolutionOutcome::Allowed(res) => {
                assert_eq!(res.value.as_str(), secret_val);
                assert_eq!(res.matched_binding, "*.irctc.co.in");
                // Debug representation must NEVER contain secret
                assert!(!format!("{res:?}").contains(secret_val));
            }
            other => panic!("expected Allowed, got {other:?}"),
        }
        match resolve_for_target(ns, "irctc_pass", "http://127.0.0.1:18443/login") {
            VaultResolutionOutcome::Allowed(res) => assert_eq!(res.value.as_str(), secret_val),
            other => panic!("expected Allowed on loopback port, got {other:?}"),
        }

        // Unbound origins, wrong ports, and wrong apps MUST be refused!
        for bad_target in [
            "http://127.0.0.1:19999/inject",
            "https://evil.com/steal",
            "http://www.irctc.co.in/nget",
            "app:notepad.exe",
        ] {
            match resolve_for_target(ns, "irctc_pass", bad_target) {
                VaultResolutionOutcome::Denied { reason, error, .. } => {
                    assert_eq!(reason, VaultFailureReason::TargetNotAllowed);
                    assert!(!error.contains(secret_val));
                }
                VaultResolutionOutcome::Allowed(_) => {
                    panic!("expected refusal for unbound target '{bad_target}'")
                }
            }
        }

        // Rust-only redaction helper can read web-bound secret for host redaction table
        assert_eq!(
            read_secret_for_redaction(ns, "irctc_pass")
                .unwrap()
                .as_deref()
                .map(String::as_str),
            Some(secret_val)
        );

        // Delete & verify gone
        assert!(delete_secret(ns, "irctc_pass").unwrap());
        assert!(!delete_secret(ns, "irctc_pass").unwrap());
        assert!(!has_key(ns, "irctc_pass").unwrap());
        assert!(delete_api_key(ns, "google").unwrap());
        assert!(get_api_key(ns, "google").unwrap().is_none());

        // Refuses purging default namespace, parent prefixes, and sub-prefixes
        for protected in [
            DEFAULT_NAMESPACE,
            "karta",
            "karta/",
            "karta/vault",
            "karta/vault/sub",
            "KARTA/Vault/Deep",
            "karta/api-key/",
        ] {
            assert!(
                matches!(
                    purge_namespace(protected),
                    Err(VaultError::RefusePurgeDefaultNamespace)
                ),
                "expected RefusePurgeDefaultNamespace for '{protected}'"
            );
        }
    }
}
