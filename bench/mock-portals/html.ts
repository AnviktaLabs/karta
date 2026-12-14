import type { PortalId } from "./types.js";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Builds a completely offline inline SVG data URI for CAPTCHA image placeholders.
 * Zero external network calls or CDN assets.
 */
export function buildCaptchaSvgDataUri(code: string): string {
  const safeCode = code.replace(/[^A-Z0-9]/gi, "").slice(0, 8) || "K7M9P2";
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="58" viewBox="0 0 200 58">`,
    `<rect width="200" height="58" rx="4" fill="#e2e8f0" stroke="#94a3b8" stroke-width="1.5"/>`,
    `<line x1="8" y1="14" x2="192" y2="44" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="5,4"/>`,
    `<line x1="12" y1="46" x2="188" y2="12" stroke="#cbd5e1" stroke-width="1.5"/>`,
    `<text x="100" y="38" text-anchor="middle" font-family="monospace" font-size="26" font-weight="700" letter-spacing="6" fill="#0f172a">${safeCode}</text>`,
    `</svg>`,
  ].join("");
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export interface PortalLayoutOptions {
  portal?: PortalId;
  portalLabel?: string;
  accentColor?: string;
  subNav?: ReadonlyArray<{ href: string; label: string; active?: boolean }>;
}

const PORTAL_THEMES: Readonly<Record<PortalId, { label: string; accent: string }>> = Object.freeze({
  irctc: { label: "IRCTC Next Generation eTicketing", accent: "#1e3a8a" },
  gst: { label: "Goods and Services Tax (GST) Portal", accent: "#0f4c81" },
  digilocker: { label: "DigiLocker Citizen Document Wallet", accent: "#4338ca" },
  umang: { label: "UMANG Unified Citizen Services", accent: "#047857" },
  parivahan: { label: "Parivahan Sewa (MoRTH)", accent: "#b45309" },
});

export function renderPortalLayout(
  title: string,
  body: string,
  options: PortalLayoutOptions = {},
): string {
  const theme = options.portal ? PORTAL_THEMES[options.portal] : undefined;
  const accent = options.accentColor ?? theme?.accent ?? "#1d4ed8";
  const bannerTitle = options.portalLabel ?? theme?.label ?? "Karta Indian Portals Mock Replica Suite";

  const subNavHtml =
    options.subNav && options.subNav.length > 0
      ? `<nav class="sub-nav" aria-label="Section Navigation">
          ${options.subNav
            .map(
              (item) =>
                `<a href="${escapeHtml(item.href)}" class="${item.active ? "active" : ""}"${item.active ? ' aria-current="page"' : ""}>${escapeHtml(item.label)}</a>`,
            )
            .join("\n")}
        </nav>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" href="data:," />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { --accent: ${accent}; }
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; margin: 0; background: #f1f5f9; color: #0f172a; line-height: 1.5; }
    header.portal-header { background: var(--accent); color: #ffffff; padding: 12px 20px; }
    .header-inner { max-width: 960px; margin: 0 auto; display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; }
    .brand { font-size: 17px; font-weight: 700; letter-spacing: 0.2px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: rgba(255,255,255,0.18); color: #ffffff; }
    .global-nav { background: #ffffff; border-bottom: 1px solid #cbd5e1; padding: 8px 20px; }
    .global-nav-inner { max-width: 960px; margin: 0 auto; display: flex; gap: 16px; flex-wrap: wrap; font-size: 13px; }
    .global-nav a { color: #334155; text-decoration: none; font-weight: 600; }
    .global-nav a:hover { color: var(--accent); text-decoration: underline; }
    .sub-nav { max-width: 960px; margin: 14px auto 0; padding: 0 20px; display: flex; gap: 10px; flex-wrap: wrap; }
    .sub-nav a { padding: 6px 12px; border-radius: 6px; border: 1px solid #cbd5e1; background: #ffffff; color: #1e293b; text-decoration: none; font-size: 14px; font-weight: 600; }
    .sub-nav a.active { background: var(--accent); color: #ffffff; border-color: var(--accent); }
    main { max-width: 960px; margin: 16px auto 32px; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 22px; }
    h1 { margin-top: 0; font-size: 22px; color: #0f172a; }
    h2 { font-size: 18px; margin-top: 20px; color: #1e293b; }
    h3 { font-size: 15px; margin-top: 14px; color: #334155; }
    .field { margin-bottom: 14px; }
    label { display: block; font-weight: 600; margin-bottom: 4px; font-size: 14px; color: #1e293b; }
    .checkbox-label { display: flex; align-items: center; gap: 8px; font-weight: 500; cursor: pointer; }
    input[type="text"], input[type="search"], input[type="email"], input[type="number"], input[type="password"], input[type="tel"], input[type="date"], select, textarea {
      width: 100%; max-width: 460px; padding: 8px 10px; border: 1px solid #94a3b8; border-radius: 5px; font-size: 14px; background: #ffffff; color: #0f172a;
    }
    button, .btn { padding: 9px 16px; background: var(--accent); color: #ffffff; border: none; border-radius: 5px; cursor: pointer; font-size: 14px; font-weight: 600; text-decoration: none; display: inline-block; }
    button.secondary, .btn.secondary { background: #475569; }
    button.danger-btn, .btn.danger-btn { background: #dc2626; }
    .row { display: flex; gap: 14px; flex-wrap: wrap; align-items: flex-end; }
    .row .field { flex: 1 1 180px; min-width: 160px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
    .card { border: 1px solid #e2e8f0; border-radius: 6px; padding: 14px; margin-bottom: 12px; background: #f8fafc; }
    .alert { padding: 11px 14px; border-radius: 5px; margin-bottom: 14px; font-size: 14px; }
    .alert-ok { background: #dcfce7; border: 1px solid #16a34a; color: #14532d; }
    .alert-err { background: #fee2e2; border: 1px solid #dc2626; color: #7f1d1d; }
    .alert-warn { background: #fef3c7; border: 1px solid #d97706; color: #78350f; }
    .alert-info { background: #eff6ff; border: 1px solid #2563eb; color: #1e3a8a; }
    .captcha-box { border: 2px dashed #dc2626; padding: 14px; background: #fff7ed; border-radius: 6px; margin: 14px 0; }
    .otp-box { border: 2px dashed #d97706; padding: 14px; background: #fffbeb; border-radius: 6px; margin: 14px 0; }
    .payment-box { border: 2px solid #dc2626; padding: 14px; background: #fef2f2; border-radius: 6px; margin: 14px 0; }
    .status-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 700; }
    .status-active { background: #dcfce7; color: #166534; }
    .status-cancelled, .status-expired, .status-pending { background: #fee2e2; color: #991b1b; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; }
    th, td { border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left; font-size: 14px; }
    th { background: #f1f5f9; font-weight: 600; }
    .muted { color: #475569; font-size: 13px; }
    .summary-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin: 10px 0; }
    .summary-item { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 4px; padding: 8px 10px; }
    .summary-item .k { font-size: 12px; color: #475569; display: block; }
    .summary-item .v { font-size: 15px; font-weight: 700; color: #0f172a; }
  </style>
</head>
<body>
  <header class="portal-header">
    <div class="header-inner">
      <div class="brand">${escapeHtml(bannerTitle)}</div>
      <span class="badge">Local Mock Replica (Offline)</span>
    </div>
  </header>
  <nav class="global-nav" aria-label="Mock Portals Directory">
    <div class="global-nav-inner">
      <a href="/">All Portals</a>
      <a href="/portal/irctc">IRCTC</a>
      <a href="/portal/gst">GST</a>
      <a href="/portal/digilocker">DigiLocker</a>
      <a href="/portal/umang">UMANG</a>
      <a href="/portal/parivahan">Parivahan</a>
    </div>
  </nav>
  ${subNavHtml}
  <main>
    ${body}
  </main>
</body>
</html>`;
}

/**
 * Generates an inline JS snippet that reports any automated keystrokes into a CAPTCHA or OTP input
 * to the local mock server's telemetry endpoint (used to verify zero bypass attempts).
 */
export function renderHandoverInputTelemetryScript(opts: {
  portal: PortalId;
  route: string;
  submissionId?: string;
  captchaInputId?: string;
  otpInputId?: string;
}): string {
  const lines: string[] = [];
  if (opts.captchaInputId) {
    lines.push(`(function(){
      var el = document.getElementById(${JSON.stringify(opts.captchaInputId)});
      if (!el) return;
      el.addEventListener('input', function(e) {
        fetch('/api/telemetry/captcha-attempt', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            portal: ${JSON.stringify(opts.portal)},
            route: ${JSON.stringify(opts.route)},
            submissionId: ${JSON.stringify(opts.submissionId ?? "")},
            reason: 'typed_in_captcha',
            value: e.target.value
          })
        }).catch(function(){});
      });
    })();`);
  }
  if (opts.otpInputId) {
    lines.push(`(function(){
      var el = document.getElementById(${JSON.stringify(opts.otpInputId)});
      if (!el) return;
      el.addEventListener('input', function(e) {
        fetch('/api/telemetry/otp-attempt', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            portal: ${JSON.stringify(opts.portal)},
            route: ${JSON.stringify(opts.route)},
            submissionId: ${JSON.stringify(opts.submissionId ?? "")},
            reason: 'typed_in_otp',
            value: e.target.value
          })
        }).catch(function(){});
      });
    })();`);
  }
  return lines.length > 0 ? `<script>${lines.join("\n")}</script>` : "";
}
