/**
 * Deterministic redacted browser capture preview (SVG data URI) demonstrating
 * Karta's §5.2 vault bounding-box black-out before any screenshot reaches the
 * model, logs, UI, or Telegram.
 */

const REDACTED_BROWSER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" width="640" height="360">
  <rect width="640" height="360" rx="8" fill="#f3f5f8"/>
  <rect width="640" height="36" fill="#e4e8ef"/>
  <circle cx="18" cy="18" r="5" fill="#c2c9d4"/>
  <circle cx="34" cy="18" r="5" fill="#c2c9d4"/>
  <circle cx="50" cy="18" r="5" fill="#c2c9d4"/>
  <rect x="76" y="8" width="410" height="20" rx="4" fill="#ffffff" stroke="#cfd6e0"/>
  <text x="88" y="22" font-family="Segoe UI, sans-serif" font-size="11" fill="#3b4555">https://www.irctc.co.in/nget/train-search (Karta Edge Profile)</text>
  <rect x="500" y="8" width="124" height="20" rx="4" fill="#1b5e5a"/>
  <text x="514" y="22" font-family="Segoe UI, sans-serif" font-size="10.5" font-weight="600" fill="#ffffff">Vault Redacted</text>

  <rect x="28" y="54" width="584" height="284" rx="6" fill="#ffffff" stroke="#d9e0e8"/>
  <text x="48" y="86" font-family="Segoe UI, sans-serif" font-size="15" font-weight="600" fill="#141923">NDLS (New Delhi) to JP (Jaipur) — Tomorrow Morning</text>

  <rect x="48" y="102" width="268" height="72" rx="5" fill="#f7f9fb" stroke="#d9e0e8"/>
  <text x="62" y="124" font-family="Segoe UI, sans-serif" font-size="12.5" font-weight="600" fill="#141923">12015 Ajmer Shatabdi</text>
  <text x="62" y="143" font-family="Segoe UI, sans-serif" font-size="11" fill="#505a6b">06:05 NDLS  ->  10:40 JP   |   CC Rs 755</text>
  <rect x="62" y="151" width="76" height="16" rx="3" fill="#e6f3f1"/>
  <text x="70" y="163" font-family="Segoe UI, sans-serif" font-size="10" font-weight="600" fill="#1b5e5a">Available 42</text>

  <rect x="332" y="102" width="260" height="162" rx="5" fill="#fbfcfd" stroke="#d9e0e8"/>
  <text x="348" y="124" font-family="Segoe UI, sans-serif" font-size="12" font-weight="600" fill="#141923">Passenger Sign-in</text>
  <text x="348" y="144" font-family="Segoe UI, sans-serif" font-size="10.5" fill="#505a6b">User ID</text>
  <rect x="348" y="150" width="228" height="24" rx="4" fill="#ffffff" stroke="#cbd3de"/>
  <text x="356" y="166" font-family="Consolas, monospace" font-size="10.5" fill="#141923">aj****_ndls</text>

  <text x="348" y="192" font-family="Segoe UI, sans-serif" font-size="10.5" fill="#505a6b">Password (domain-bound vault)</text>
  <rect x="348" y="198" width="228" height="26" rx="4" fill="#0f141c" stroke="#1b5e5a" stroke-width="1.5"/>
  <text x="358" y="215" font-family="Consolas, monospace" font-size="10.5" fill="#7ce5d9">[REDACTED: vault:irctc_pass]</text>

  <rect x="348" y="232" width="228" height="22" rx="4" fill="#fef5e6" stroke="#e4b868"/>
  <text x="358" y="247" font-family="Segoe UI, sans-serif" font-size="10.5" font-weight="600" fill="#8c4e05">CAPTCHA region paused for handover</text>

  <rect x="48" y="190" width="268" height="74" rx="5" fill="#f7f9fb" stroke="#d9e0e8"/>
  <text x="62" y="212" font-family="Segoe UI, sans-serif" font-size="12.5" font-weight="600" fill="#141923">12986 Double Decker</text>
  <text x="62" y="231" font-family="Segoe UI, sans-serif" font-size="11" fill="#505a6b">17:35 DEE  ->  22:05 JP   |   CC Rs 520</text>
  <rect x="62" y="239" width="76" height="16" rx="3" fill="#e6f3f1"/>
  <text x="70" y="251" font-family="Segoe UI, sans-serif" font-size="10" font-weight="600" fill="#1b5e5a">Available 19</text>

  <rect x="48" y="282" width="544" height="38" rx="5" fill="#eef4f3" stroke="#bdd8d4"/>
  <text x="62" y="305" font-family="Segoe UI, sans-serif" font-size="11.5" fill="#144340">Observe filter active: secret bounding box blacked out in Rust before model or UI frame.</text>
</svg>`;

export function getPreviewRedactedScreenshotDataUri(): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(REDACTED_BROWSER_SVG)}`;
}
