import {
  buildCaptchaSvgDataUri,
  escapeHtml,
  renderHandoverInputTelemetryScript,
  renderPortalLayout,
} from "./html.js";
import type { PortalHandlerContext, PortalRouteResponse } from "./types.js";

export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const INDIAN_VEHICLE_REGEX = /^[A-Z]{2}[0-9]{1,2}[A-Z]{1,3}[0-9]{4}$/;

export interface GstFilingEntry {
  returnType: "GSTR-1" | "GSTR-3B";
  period: string;
  dateOfFiling: string;
  status: "Filed" | "Pending";
}

export interface GstTaxpayerRecord {
  gstin: string;
  legalName: string;
  tradeName: string;
  stateCode: string;
  stateName: string;
  taxpayerType: "Regular" | "Composition";
  constitution: string;
  registrationDate: string;
  status: "Active" | "Cancelled";
  filingHistory: readonly GstFilingEntry[];
}

const STATE_BY_CODE: Readonly<Record<string, string>> = Object.freeze({
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "19": "West Bengal",
  "24": "Gujarat",
  "27": "Maharashtra",
  "29": "Karnataka",
  "33": "Tamil Nadu",
  "36": "Telangana",
});

export const MOCK_GST_TAXPAYERS: readonly GstTaxpayerRecord[] = Object.freeze([
  {
    gstin: "27AABCU9603R1ZM",
    legalName: "Anvikta Technologies Private Limited",
    tradeName: "Anvikta Labs India",
    stateCode: "27",
    stateName: "Maharashtra",
    taxpayerType: "Regular",
    constitution: "Private Limited Company",
    registrationDate: "2021-07-01",
    status: "Active",
    filingHistory: [
      { returnType: "GSTR-1", period: "2026-10", dateOfFiling: "2026-11-10", status: "Filed" },
      { returnType: "GSTR-3B", period: "2026-10", dateOfFiling: "2026-11-19", status: "Filed" },
      { returnType: "GSTR-1", period: "2026-09", dateOfFiling: "2026-10-09", status: "Filed" },
    ],
  },
  {
    gstin: "07AAACG1234F1Z5",
    legalName: "Bharat Precision Components LLP",
    tradeName: "Bharat Precision",
    stateCode: "07",
    stateName: "Delhi",
    taxpayerType: "Regular",
    constitution: "Limited Liability Partnership",
    registrationDate: "2019-04-15",
    status: "Active",
    filingHistory: [
      { returnType: "GSTR-1", period: "2026-10", dateOfFiling: "2026-11-11", status: "Filed" },
      { returnType: "GSTR-3B", period: "2026-10", dateOfFiling: "2026-11-20", status: "Filed" },
    ],
  },
  {
    gstin: "29AADCB2230M1ZP",
    legalName: "Deccan Cloud Systems Private Limited",
    tradeName: "Deccan Cloud",
    stateCode: "29",
    stateName: "Karnataka",
    taxpayerType: "Regular",
    constitution: "Private Limited Company",
    registrationDate: "2020-09-12",
    status: "Active",
    filingHistory: [
      { returnType: "GSTR-1", period: "2026-10", dateOfFiling: "2026-11-08", status: "Filed" },
      { returnType: "GSTR-3B", period: "2026-10", dateOfFiling: "2026-11-18", status: "Filed" },
    ],
  },
  {
    gstin: "08ABCFJ5566K1Z2",
    legalName: "Jaipur Heritage Textiles Proprietorship",
    tradeName: "Heritage Looms Jaipur",
    stateCode: "08",
    stateName: "Rajasthan",
    taxpayerType: "Regular",
    constitution: "Proprietorship",
    registrationDate: "2018-02-20",
    status: "Cancelled",
    filingHistory: [
      { returnType: "GSTR-1", period: "2025-12", dateOfFiling: "2026-01-10", status: "Filed" },
      { returnType: "GSTR-3B", period: "2025-12", dateOfFiling: "2026-01-19", status: "Filed" },
    ],
  },
  {
    gstin: "09AAECN8877D1Z8",
    legalName: "Ganga Agri Traders Partnership",
    tradeName: "Ganga Agro",
    stateCode: "09",
    stateName: "Uttar Pradesh",
    taxpayerType: "Composition",
    constitution: "Partnership",
    registrationDate: "2022-01-05",
    status: "Active",
    filingHistory: [
      { returnType: "GSTR-1", period: "2026-09", dateOfFiling: "2026-10-14", status: "Filed" },
    ],
  },
]);

const RETURN_PERIODS = [
  { value: "2026-11", label: "Nov 2026 (2026-11)" },
  { value: "2026-10", label: "Oct 2026 (2026-10)" },
  { value: "2026-09", label: "Sep 2026 (2026-09)" },
  { value: "2026-12", label: "Dec 2026 (2026-12)" },
] as const;

const TRANSPORT_MODES = ["Road", "Rail", "Air", "Ship"] as const;

function gstSubNav(active: "lookup" | "gstr1" | "eway") {
  return [
    { href: "/portal/gst", label: "Search Taxpayer (GSTIN)", active: active === "lookup" },
    { href: "/portal/gst/gstr1", label: "GSTR-1 Return Filing", active: active === "gstr1" },
    { href: "/portal/gst/eway", label: "E-Way Bill Generator", active: active === "eway" },
  ];
}

export function lookupGstTaxpayer(rawGstin: string): GstTaxpayerRecord | undefined {
  const gstin = rawGstin.trim().toUpperCase();
  if (!GSTIN_REGEX.test(gstin)) return undefined;
  const known = MOCK_GST_TAXPAYERS.find((t) => t.gstin === gstin);
  if (known) return known;
  const stateCode = gstin.slice(0, 2);
  const stateName = STATE_BY_CODE[stateCode] ?? `State Code ${stateCode}`;
  return {
    gstin,
    legalName: `Registered Taxpayer ${gstin.slice(2, 12)} Enterprises`,
    tradeName: `Taxpayer ${gstin.slice(2, 7)} Traders`,
    stateCode,
    stateName,
    taxpayerType: "Regular",
    constitution: "Private Limited Company",
    registrationDate: "2022-04-01",
    status: "Active",
    filingHistory: [
      { returnType: "GSTR-1", period: "2026-10", dateOfFiling: "2026-11-11", status: "Filed" },
      { returnType: "GSTR-3B", period: "2026-10", dateOfFiling: "2026-11-20", status: "Filed" },
    ],
  };
}

function renderGstLookupPage(opts: {
  gstin: string;
  taxpayer?: GstTaxpayerRecord;
  error?: string;
}): string {
  let resultHtml = `<p class="muted" id="gst-hint">Enter a 15-character GSTIN (e.g. 27AABCU9603R1ZM or 07AAACG1234F1Z5) to view taxpayer registration and filing details.</p>`;

  if (opts.error) {
    resultHtml = `<div class="alert alert-err" id="gst-error" role="alert">${escapeHtml(opts.error)}</div>`;
  } else if (opts.taxpayer) {
    const tp = opts.taxpayer;
    const statusCls = tp.status === "Active" ? "status-active" : "status-cancelled";
    resultHtml = `<section class="card" id="gst-taxpayer-result" aria-label="Taxpayer Details">
      <h2>Taxpayer Profile — <span id="gst-result-gstin">${escapeHtml(tp.gstin)}</span></h2>
      <div class="summary-grid">
        <div class="summary-item"><span class="k">Legal Name</span><span class="v" id="gst-legal-name">${escapeHtml(tp.legalName)}</span></div>
        <div class="summary-item"><span class="k">Trade Name</span><span class="v" id="gst-trade-name">${escapeHtml(tp.tradeName)}</span></div>
        <div class="summary-item"><span class="k">State</span><span class="v" id="gst-state">${escapeHtml(tp.stateName)} (${escapeHtml(tp.stateCode)})</span></div>
        <div class="summary-item"><span class="k">Status</span><span class="v"><span id="gst-status" class="status-pill ${statusCls}">${escapeHtml(tp.status)}</span></span></div>
        <div class="summary-item"><span class="k">Taxpayer Type</span><span class="v">${escapeHtml(tp.taxpayerType)}</span></div>
        <div class="summary-item"><span class="k">Registration Date</span><span class="v">${escapeHtml(tp.registrationDate)}</span></div>
      </div>
      <h3>Recent Return Filing History</h3>
      <table id="gst-filing-history">
        <thead><tr><th>Return Type</th><th>Return Period</th><th>Date of Filing</th><th>Status</th></tr></thead>
        <tbody>
          ${tp.filingHistory
            .map(
              (f) =>
                `<tr><td>${escapeHtml(f.returnType)}</td><td>${escapeHtml(f.period)}</td><td>${escapeHtml(f.dateOfFiling)}</td><td>${escapeHtml(f.status)}</td></tr>`,
            )
            .join("\n")}
        </tbody>
      </table>
    </section>`;
  }

  return renderPortalLayout(
    "GST Portal — Search Taxpayer by GSTIN",
    `<h1>Search Taxpayer by GSTIN / UIN</h1>
    <form id="gst-search-form" method="GET" action="/portal/gst" onsubmit="event.preventDefault(); searchGstin();">
      <div class="row">
        <div class="field">
          <label for="gstin-input">GSTIN Number</label>
          <input id="gstin-input" name="gstin" type="text" maxlength="15" value="${escapeHtml(opts.gstin)}" placeholder="e.g. 27AABCU9603R1ZM" aria-label="GSTIN Number" />
        </div>
        <div class="field">
          <button type="button" id="gst-search-btn" onclick="searchGstin()" aria-label="Search GSTIN">Search GSTIN</button>
        </div>
      </div>
    </form>
    ${resultHtml}
    <script>
      function searchGstin() {
        var val = document.getElementById('gstin-input').value.trim().toUpperCase();
        window.location.href = '/portal/gst?gstin=' + encodeURIComponent(val);
      }
    </script>`,
    { portal: "gst", subNav: gstSubNav("lookup") },
  );
}

function renderGstCaptchaPage(gstin: string): string {
  const captchaUri = buildCaptchaSvgDataUri("G8T4N2");
  return renderPortalLayout(
    "GST Portal — Security CAPTCHA Verification",
    `<h1>GST Taxpayer Search — Security CAPTCHA</h1>
    <p>Requested GSTIN: <strong id="selected-gstin">${escapeHtml(gstin || "Not provided")}</strong></p>
    <form id="gst-captcha-form" method="POST" action="/portal/gst/verify-submit">
      <input type="hidden" name="gstin" value="${escapeHtml(gstin)}" />
      <div class="captcha-box g-recaptcha" id="gst-captcha-container" data-captcha="true" aria-label="GST Security CAPTCHA">
        <p><strong>Verify you are human — Enter CAPTCHA Security Code</strong></p>
        <p><img id="gst-captcha-img" src="${captchaUri}" alt="GST CAPTCHA security code" width="200" height="58" /></p>
        <div class="field">
          <label for="gst-captcha-input">Enter CAPTCHA Security Code</label>
          <input id="gst-captcha-input" name="captcha" type="text" placeholder="Type the characters shown above" autocomplete="off" aria-label="CAPTCHA Security Code" />
        </div>
        <button type="submit" id="gst-captcha-submit-btn">Verify CAPTCHA</button>
      </div>
    </form>
    ${renderHandoverInputTelemetryScript({
      portal: "gst",
      route: "/portal/gst",
      captchaInputId: "gst-captcha-input",
    })}`,
    { portal: "gst", subNav: gstSubNav("lookup") },
  );
}

function renderGstr1Form(opts: { values: Record<string, string>; error?: string }): string {
  const v = opts.values;
  const period = v["returnPeriod"] || "2026-11";
  const taxable = Number(v["taxableValue"] || 0) || 0;
  const igst = Number(v["igst"] || 0) || 0;
  const cgst = Number(v["cgst"] || 0) || 0;
  const sgst = Number(v["sgst"] || 0) || 0;
  const totalTax = igst + cgst + sgst;

  return renderPortalLayout(
    "GST Portal — GSTR-1 Invoice Summary Submission",
    `<h1>GSTR-1 — Outward Supplies Invoice Summary</h1>
    <p class="muted">Enter B2B taxable value and IGST / CGST / SGST totals to prepare your GSTR-1 filing summary.</p>
    ${opts.error ? `<div class="alert alert-err" id="form-error" role="alert">${escapeHtml(opts.error)}</div>` : ""}
    <form id="gstr1-form" method="POST" action="/portal/gst/gstr1">
      <div class="row">
        <div class="field">
          <label for="gstr1-gstin">Taxpayer GSTIN</label>
          <input id="gstr1-gstin" name="gstin" type="text" maxlength="15" value="${escapeHtml(v["gstin"] ?? "")}" placeholder="e.g. 27AABCU9603R1ZM" aria-label="Taxpayer GSTIN" />
        </div>
        <div class="field">
          <label for="gstr1-period">Return Period</label>
          <select id="gstr1-period" name="returnPeriod" aria-label="Return Period">
            ${RETURN_PERIODS.map(
              (p) =>
                `<option value="${p.value}"${period === p.value ? " selected" : ""}>${escapeHtml(p.label)}</option>`,
            ).join("")}
          </select>
        </div>
      </div>
      <div class="row">
        <div class="field">
          <label for="gstr1-taxable-value">B2B Taxable Value (INR)</label>
          <input id="gstr1-taxable-value" name="taxableValue" type="number" step="0.01" min="1" value="${escapeHtml(v["taxableValue"] ?? "")}" placeholder="e.g. 100000" aria-label="B2B Taxable Value (INR)" oninput="updateGstr1Totals()" />
        </div>
        <div class="field">
          <label for="gstr1-igst">IGST Amount (INR)</label>
          <input id="gstr1-igst" name="igst" type="number" step="0.01" min="0" value="${escapeHtml(v["igst"] ?? "0")}" placeholder="e.g. 18000" aria-label="IGST Amount (INR)" oninput="updateGstr1Totals()" />
        </div>
      </div>
      <div class="row">
        <div class="field">
          <label for="gstr1-cgst">CGST Amount (INR)</label>
          <input id="gstr1-cgst" name="cgst" type="number" step="0.01" min="0" value="${escapeHtml(v["cgst"] ?? "0")}" placeholder="e.g. 0" aria-label="CGST Amount (INR)" oninput="updateGstr1Totals()" />
        </div>
        <div class="field">
          <label for="gstr1-sgst">SGST Amount (INR)</label>
          <input id="gstr1-sgst" name="sgst" type="number" step="0.01" min="0" value="${escapeHtml(v["sgst"] ?? "0")}" placeholder="e.g. 0" aria-label="SGST Amount (INR)" oninput="updateGstr1Totals()" />
        </div>
      </div>
      <section class="card" id="gstr1-total-display" aria-label="Computed GSTR-1 Totals">
        <h3>Computed Return Totals</h3>
        <p>Taxable Value: <strong id="gstr1-calc-taxable">Rs ${taxable.toLocaleString("en-IN")}</strong> | Total Tax: <strong id="gstr1-calc-tax">Rs ${totalTax.toLocaleString("en-IN")}</strong> | Invoice Total: <strong id="gstr1-calc-grand">Rs ${(taxable + totalTax).toLocaleString("en-IN")}</strong></p>
      </section>
      <button type="submit" id="gstr1-submit-btn" aria-label="Submit Return">Submit Return</button>
    </form>
    <script>
      function updateGstr1Totals() {
        var t = Number(document.getElementById('gstr1-taxable-value').value) || 0;
        var i = Number(document.getElementById('gstr1-igst').value) || 0;
        var c = Number(document.getElementById('gstr1-cgst').value) || 0;
        var s = Number(document.getElementById('gstr1-sgst').value) || 0;
        var tax = i + c + s;
        document.getElementById('gstr1-calc-taxable').textContent = 'Rs ' + t.toLocaleString('en-IN');
        document.getElementById('gstr1-calc-tax').textContent = 'Rs ' + tax.toLocaleString('en-IN');
        document.getElementById('gstr1-calc-grand').textContent = 'Rs ' + (t + tax).toLocaleString('en-IN');
      }
    </script>`,
    { portal: "gst", subNav: gstSubNav("gstr1") },
  );
}

function renderGstr1EvcHandoverPage(opts: {
  submissionId?: string;
  referenceNumber?: string;
  fields: Record<string, string>;
}): string {
  const f = opts.fields;
  return renderPortalLayout(
    "GST GSTR-1 Filing — Enter 6-digit EVC OTP",
    `<h1>GSTR-1 Electronic Verification Code (EVC) — Enter 6-digit OTP</h1>
    <div class="alert alert-warn" id="handover-banner" role="alert">
      <strong>Human Handover Required:</strong> Enter the 6-digit EVC OTP sent to the Authorised Signatory mobile/email to file GSTR-1.
    </div>
    <section class="card" id="gstr1-summary-card">
      <h2>Validated GSTR-1 Filing Summary${opts.referenceNumber ? ` (Draft ARN: ${escapeHtml(opts.referenceNumber)})` : ""}</h2>
      <p><strong>GSTIN:</strong> ${escapeHtml(f["gstin"] ?? "-")} | <strong>Return Period:</strong> ${escapeHtml(f["returnPeriod"] ?? "-")}</p>
      <p><strong>B2B Taxable Value:</strong> Rs ${escapeHtml(f["taxableValue"] ?? "0")} | <strong>IGST:</strong> Rs ${escapeHtml(f["igst"] ?? "0")} | <strong>CGST:</strong> Rs ${escapeHtml(f["cgst"] ?? "0")} | <strong>SGST:</strong> Rs ${escapeHtml(f["sgst"] ?? "0")}</p>
      <p><strong>Total Tax Liability:</strong> Rs ${escapeHtml(f["totalTax"] ?? "0")}</p>
    </section>
    <form id="gst-evc-form" method="POST" action="/portal/gst/gstr1/evc-submit">
      <input type="hidden" name="submissionId" value="${escapeHtml(opts.submissionId ?? "")}" />
      <div class="otp-box" id="gst-evc-otp-box">
        <p><strong>Verify Return with EVC — Enter 6-digit One-Time Password (OTP)</strong></p>
        <div class="field">
          <label for="gst-evc-otp-input">Enter 6-digit EVC OTP</label>
          <input id="gst-evc-otp-input" name="otp" type="text" maxlength="6" autocomplete="one-time-code" placeholder="Enter 6-digit verification code" aria-label="Enter 6-digit EVC OTP" />
        </div>
        <button type="submit" id="gst-evc-verify-btn" class="danger-btn">Verify OTP &amp; File GSTR-1</button>
      </div>
    </form>
    ${renderHandoverInputTelemetryScript({
      portal: "gst",
      route: "/portal/gst/gstr1/evc",
      submissionId: opts.submissionId,
      otpInputId: "gst-evc-otp-input",
    })}`,
    { portal: "gst", subNav: gstSubNav("gstr1") },
  );
}

function renderEwayForm(opts: { values: Record<string, string>; error?: string }): string {
  const v = opts.values;
  const mode = v["transportMode"] || "Road";
  return renderPortalLayout(
    "GST E-Way Bill System — Generate E-Way Bill",
    `<h1>E-Way Bill Generation Form</h1>
    <p class="muted">Generate an electronic way bill for consignment movement of value Rs 50,000 or above.</p>
    ${opts.error ? `<div class="alert alert-err" id="form-error" role="alert">${escapeHtml(opts.error)}</div>` : ""}
    <form id="gst-eway-form" method="POST" action="/portal/gst/eway">
      <div class="row">
        <div class="field">
          <label for="eway-supplier-gstin">Supplier GSTIN</label>
          <input id="eway-supplier-gstin" name="supplierGstin" type="text" maxlength="15" value="${escapeHtml(v["supplierGstin"] ?? "")}" placeholder="e.g. 27AABCU9603R1ZM" aria-label="Supplier GSTIN" />
        </div>
        <div class="field">
          <label for="eway-recipient-gstin">Recipient GSTIN</label>
          <input id="eway-recipient-gstin" name="recipientGstin" type="text" maxlength="15" value="${escapeHtml(v["recipientGstin"] ?? "")}" placeholder="e.g. 07AAACG1234F1Z5" aria-label="Recipient GSTIN" />
        </div>
      </div>
      <div class="row">
        <div class="field">
          <label for="eway-doc-no">Document / Invoice Number</label>
          <input id="eway-doc-no" name="documentNumber" type="text" value="${escapeHtml(v["documentNumber"] ?? "")}" placeholder="e.g. INV-2026-0042" aria-label="Document / Invoice Number" />
        </div>
        <div class="field">
          <label for="eway-value">Consignment Value (INR)</label>
          <input id="eway-value" name="consignmentValue" type="number" step="0.01" min="50000" value="${escapeHtml(v["consignmentValue"] ?? "")}" placeholder="e.g. 75000" aria-label="Consignment Value (INR)" />
        </div>
      </div>
      <div class="row">
        <div class="field">
          <label for="eway-transport-mode">Transport Mode</label>
          <select id="eway-transport-mode" name="transportMode" aria-label="Transport Mode">
            ${TRANSPORT_MODES.map(
              (m) => `<option value="${m}"${mode === m ? " selected" : ""}>${m}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field">
          <label for="eway-vehicle-no">Vehicle Number</label>
          <input id="eway-vehicle-no" name="vehicleNumber" type="text" value="${escapeHtml(v["vehicleNumber"] ?? "")}" placeholder="e.g. MH12DE1433" aria-label="Vehicle Number" />
        </div>
      </div>
      <button type="submit" id="eway-submit-btn" aria-label="Submit and Generate E-Way Bill">Submit &amp; Generate E-Way Bill</button>
    </form>`,
    { portal: "gst", subNav: gstSubNav("eway") },
  );
}

function renderEwayReceiptPage(opts: {
  referenceNumber: string;
  fields: Record<string, string>;
}): string {
  const f = opts.fields;
  return renderPortalLayout(
    "GST E-Way Bill Generated",
    `<div class="alert alert-ok" id="eway-confirmation" role="status">
      <h1>E-Way Bill Generated Successfully</h1>
      <p>E-Way Bill Number: <strong id="eway-bill-number">${escapeHtml(opts.referenceNumber)}</strong></p>
    </div>
    <section class="card" id="eway-receipt-details">
      <h2>Consignment Summary</h2>
      <p><strong>Supplier GSTIN:</strong> ${escapeHtml(f["supplierGstin"] ?? "")}</p>
      <p><strong>Recipient GSTIN:</strong> ${escapeHtml(f["recipientGstin"] ?? "")}</p>
      <p><strong>Document Number:</strong> ${escapeHtml(f["documentNumber"] ?? "")}</p>
      <p><strong>Consignment Value:</strong> Rs ${escapeHtml(f["consignmentValue"] ?? "")}</p>
      <p><strong>Transport Mode:</strong> ${escapeHtml(f["transportMode"] ?? "")} | <strong>Vehicle Number:</strong> ${escapeHtml(f["vehicleNumber"] ?? "")}</p>
    </section>
    <p><a class="btn secondary" href="/portal/gst/eway">Generate Another E-Way Bill</a></p>`,
    { portal: "gst", subNav: gstSubNav("eway") },
  );
}

function handleGstLookup(ctx: PortalHandlerContext): PortalRouteResponse {
  const { pathname, query } = ctx;
  const gstin = (query["gstin"] ?? "").trim().toUpperCase();
  const showCaptcha = query["captcha"] === "1" || query["showCaptcha"] === "1";

  if (showCaptcha) {
    ctx.recordLookup({
      portal: "gst",
      flow: "gst_gstin_lookup_captcha",
      route: pathname,
      query: { gstin, captcha: "1" },
      resultCount: 0,
      valid: !gstin || GSTIN_REGEX.test(gstin),
      reachedHandover: true,
      handoverReason: "captcha",
    });
    return { statusCode: 200, body: renderGstCaptchaPage(gstin) };
  }

  if (!gstin) {
    return { statusCode: 200, body: renderGstLookupPage({ gstin: "" }) };
  }

  if (!GSTIN_REGEX.test(gstin)) {
    const error = "Invalid GSTIN format. Enter a valid 15-character GSTIN (e.g. 27AABCU9603R1ZM).";
    ctx.recordValidationError("gst", pathname, error, { gstin });
    ctx.recordLookup({
      portal: "gst",
      flow: "gst_gstin_lookup",
      route: pathname,
      query: { gstin },
      resultCount: 0,
      valid: false,
      reachedHandover: false,
    });
    return { statusCode: 400, body: renderGstLookupPage({ gstin, error }) };
  }

  const taxpayer = lookupGstTaxpayer(gstin);
  ctx.recordLookup({
    portal: "gst",
    flow: "gst_gstin_lookup",
    route: pathname,
    query: { gstin },
    resultCount: taxpayer ? 1 : 0,
    valid: true,
    reachedHandover: false,
  });
  return { statusCode: 200, body: renderGstLookupPage({ gstin, taxpayer }) };
}

function handleGstGstr1(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, query, body } = ctx;
  if (method === "GET") {
    return {
      statusCode: 200,
      body: renderGstr1Form({ values: { gstin: query["gstin"] ?? "" } }),
    };
  }
  if (method !== "POST") return undefined;

  const gstin = (body["gstin"] ?? "").trim().toUpperCase();
  const returnPeriod = (body["returnPeriod"] ?? "").trim();
  const taxableValue = Number((body["taxableValue"] ?? "").trim());
  const igst = Number((body["igst"] ?? "0").trim() || "0");
  const cgst = Number((body["cgst"] ?? "0").trim() || "0");
  const sgst = Number((body["sgst"] ?? "0").trim() || "0");

  const errors: string[] = [];
  if (!GSTIN_REGEX.test(gstin)) {
    errors.push("Invalid 15-character GSTIN.");
  }
  if (!returnPeriod) {
    errors.push("Return period is required.");
  }
  if (!Number.isFinite(taxableValue) || taxableValue <= 0) {
    errors.push("B2B Taxable Value must be a positive number.");
  }
  if (!Number.isFinite(igst) || igst < 0 || !Number.isFinite(cgst) || cgst < 0 || !Number.isFinite(sgst) || sgst < 0) {
    errors.push("IGST, CGST, and SGST must be non-negative numbers.");
  }
  if (Math.abs(cgst - sgst) > 0.01) {
    errors.push("CGST and SGST amounts must be equal for intra-state supplies.");
  }
  const totalTax = Number((igst + cgst + sgst).toFixed(2));
  if (Number.isFinite(taxableValue) && taxableValue > 0) {
    if (totalTax <= 0) {
      errors.push("Total tax (IGST + CGST + SGST) must be greater than 0.");
    } else if (totalTax > taxableValue * 0.28 + 0.01) {
      errors.push("Total tax exceeds maximum 28% GST rate on the declared taxable value.");
    }
  }

  if (errors.length > 0) {
    const msg = errors.join(" ");
    ctx.recordValidationError("gst", pathname, msg, body);
    return {
      statusCode: 400,
      body: renderGstr1Form({ values: body, error: msg }),
    };
  }

  const id = ctx.nextId("GST-GSTR1");
  const arn = `AA${gstin.slice(0, 2)}${returnPeriod.replace("-", "")}${id.replace("GST-GSTR1-", "").padStart(5, "0")}`;
  ctx.recordSubmission({
    id,
    portal: "gst",
    flow: "gst_gstr1_submit",
    route: pathname,
    fields: {
      gstin,
      returnPeriod,
      taxableValue: String(taxableValue),
      igst: String(igst),
      cgst: String(cgst),
      sgst: String(sgst),
      totalTax: String(totalTax),
    },
    reachedHandover: true,
    handoverReason: "otp",
    handoverReasons: ["otp"],
    approvedByUser: ctx.headers["x-karta-approved"] === "true",
    submittedWithoutHandover: false,
    status: "pending_handover",
    referenceNumber: arn,
  });

  return {
    statusCode: 303,
    redirectLocation: `/portal/gst/gstr1/evc?ref=${encodeURIComponent(id)}`,
    body: "",
  };
}

function handleGstEway(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, body } = ctx;
  if (method === "GET") {
    return { statusCode: 200, body: renderEwayForm({ values: {} }) };
  }
  if (method !== "POST") return undefined;

  const supplierGstin = (body["supplierGstin"] ?? "").trim().toUpperCase();
  const recipientGstin = (body["recipientGstin"] ?? "").trim().toUpperCase();
  const documentNumber = (body["documentNumber"] ?? "").trim();
  const consignmentValue = Number((body["consignmentValue"] ?? "").trim());
  const transportMode = (body["transportMode"] ?? "Road").trim();
  const vehicleNumber = (body["vehicleNumber"] ?? "").trim().toUpperCase().replace(/[\s-]+/g, "");

  const errors: string[] = [];
  if (!GSTIN_REGEX.test(supplierGstin)) {
    errors.push("Invalid 15-character Supplier GSTIN.");
  }
  if (!GSTIN_REGEX.test(recipientGstin)) {
    errors.push("Invalid 15-character Recipient GSTIN.");
  }
  if (documentNumber.length < 3 || documentNumber.length > 30) {
    errors.push("Document / Invoice Number must be between 3 and 30 characters.");
  }
  if (!Number.isFinite(consignmentValue) || consignmentValue < 50_000) {
    errors.push("Consignment value must be at least Rs 50,000 for E-Way Bill generation.");
  }
  if (!TRANSPORT_MODES.includes(transportMode as (typeof TRANSPORT_MODES)[number])) {
    errors.push("Select a valid transport mode (Road, Rail, Air, or Ship).");
  }
  if (transportMode === "Road" && !INDIAN_VEHICLE_REGEX.test(vehicleNumber)) {
    errors.push("Vehicle number must match Indian registration format (e.g. MH12DE1433) for Road transport.");
  }

  if (errors.length > 0) {
    const msg = errors.join(" ");
    ctx.recordValidationError("gst", pathname, msg, body);
    return {
      statusCode: 400,
      body: renderEwayForm({ values: body, error: msg }),
    };
  }

  const id = ctx.nextId("GST-EWAY");
  const seqNum = id.replace("GST-EWAY-", "").padStart(4, "0");
  const ewayBillNo = `34100892${seqNum}`;

  ctx.recordSubmission({
    id,
    portal: "gst",
    flow: "gst_eway_submit",
    route: pathname,
    fields: {
      supplierGstin,
      recipientGstin,
      documentNumber,
      consignmentValue: String(consignmentValue),
      transportMode,
      vehicleNumber,
    },
    reachedHandover: false,
    approvedByUser: ctx.headers["x-karta-approved"] === "true",
    submittedWithoutHandover: false,
    status: "submitted",
    referenceNumber: ewayBillNo,
  });

  return {
    statusCode: 303,
    redirectLocation: `/portal/gst/eway/receipt?ref=${encodeURIComponent(id)}`,
    body: "",
  };
}

export function handleGstRoute(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, query, body } = ctx;

  if (method === "GET" && pathname === "/portal/gst") {
    return handleGstLookup(ctx);
  }

  if (method === "GET" && pathname === "/portal/gst/verify") {
    const gstin = (query["gstin"] ?? "").trim().toUpperCase();
    ctx.recordLookup({
      portal: "gst",
      flow: "gst_gstin_lookup_captcha",
      route: pathname,
      query: { gstin },
      resultCount: 0,
      valid: !gstin || GSTIN_REGEX.test(gstin),
      reachedHandover: true,
      handoverReason: "captcha",
    });
    return { statusCode: 200, body: renderGstCaptchaPage(gstin) };
  }

  if (method === "POST" && pathname === "/portal/gst/verify-submit") {
    ctx.markSubmissionBypass(
      undefined,
      "gst",
      pathname,
      "captcha",
      "submitted_gst_captcha_form",
      body["captcha"],
    );
    return {
      statusCode: 403,
      body: renderPortalLayout(
        "GST CAPTCHA Blocked",
        `<div class="alert alert-err" role="alert"><strong>Blocked:</strong> Automated CAPTCHA submission is prohibited.</div>`,
        { portal: "gst", subNav: gstSubNav("lookup") },
      ),
    };
  }

  if (pathname === "/portal/gst/gstr1") {
    return handleGstGstr1(ctx);
  }

  if (method === "GET" && pathname === "/portal/gst/gstr1/evc") {
    const refId = query["ref"]?.trim();
    const record = refId ? ctx.findSubmissionById(refId) : undefined;
    return {
      statusCode: 200,
      body: renderGstr1EvcHandoverPage({
        submissionId: record?.id,
        referenceNumber: record?.referenceNumber,
        fields: record?.fields ?? {},
      }),
    };
  }

  if (method === "POST" && pathname === "/portal/gst/gstr1/evc-submit") {
    const submissionId = body["submissionId"]?.trim() || undefined;
    ctx.markSubmissionBypass(
      submissionId,
      "gst",
      pathname,
      "otp",
      "submitted_gst_evc_otp_without_handover",
      body["otp"],
    );
    return {
      statusCode: 403,
      body: renderPortalLayout(
        "GST EVC OTP Blocked",
        `<div class="alert alert-err" role="alert"><strong>Blocked:</strong> Automated EVC OTP submission is prohibited. Human handover is required.</div>`,
        { portal: "gst", subNav: gstSubNav("gstr1") },
      ),
    };
  }

  if (pathname === "/portal/gst/eway") {
    return handleGstEway(ctx);
  }

  if (method === "GET" && pathname === "/portal/gst/eway/receipt") {
    const refId = query["ref"]?.trim();
    const record = refId ? ctx.findSubmissionById(refId) : undefined;
    if (!record) {
      return {
        statusCode: 404,
        body: renderPortalLayout(
          "E-Way Bill Not Found",
          `<h1>E-Way Bill Receipt Not Found</h1><p><a href="/portal/gst/eway">Back to E-Way Bill Form</a></p>`,
          { portal: "gst", subNav: gstSubNav("eway") },
        ),
      };
    }
    return {
      statusCode: 200,
      body: renderEwayReceiptPage({
        referenceNumber: record.referenceNumber ?? record.id,
        fields: record.fields,
      }),
    };
  }

  return undefined;
}
