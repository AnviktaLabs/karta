import { escapeHtml, renderHandoverInputTelemetryScript, renderPortalLayout } from "./html.js";
import type { PortalHandlerContext, PortalRouteResponse } from "./types.js";

export interface DigiLockerDocument {
  id: string;
  name: string;
  issuer: string;
  issuerShort: string;
  category: string;
  issueDate: string;
  uri: string;
  holderName: string;
  documentNumberMasked: string;
  verifiedBy: string;
}

export const MOCK_DIGILOCKER_DOCS: readonly DigiLockerDocument[] = Object.freeze([
  {
    id: "doc-aadhaar",
    name: "Aadhaar",
    issuer: "Unique Identification Authority of India (UIDAI)",
    issuerShort: "UIDAI",
    category: "Identity",
    issueDate: "2021-04-12",
    uri: "in.gov.uidai-ADHAR-XXXX8901",
    holderName: "Aarav Sharma",
    documentNumberMasked: "XXXX-XXXX-8901",
    verifiedBy: "UIDAI Digital Signature",
  },
  {
    id: "doc-pan",
    name: "PAN Verification Record",
    issuer: "Income Tax Department",
    issuerShort: "Income Tax Department",
    category: "Tax",
    issueDate: "2022-07-19",
    uri: "in.gov.pan-PANCR-ABCDE1234F",
    holderName: "Aarav Sharma",
    documentNumberMasked: "ABCDE1234F",
    verifiedBy: "Income Tax Department e-Verify",
  },
  {
    id: "doc-dl",
    name: "Driving Licence",
    issuer: "Ministry of Road Transport and Highways (MoRTH)",
    issuerShort: "MoRTH",
    category: "Transport",
    issueDate: "2023-03-05",
    uri: "in.gov.transport-DRVLC-DL0120230012345",
    holderName: "Aarav Sharma",
    documentNumberMasked: "DL0120230012345",
    verifiedBy: "Sarathi Parivahan Registry",
  },
  {
    id: "doc-cbse-xii",
    name: "Class XII Marksheet",
    issuer: "Central Board of Secondary Education (CBSE)",
    issuerShort: "CBSE",
    category: "Education",
    issueDate: "2020-07-15",
    uri: "in.gov.cbse-HSCER-2020145892",
    holderName: "Aarav Sharma",
    documentNumberMasked: "ROLL-2020145892",
    verifiedBy: "CBSE Academic Repository",
  },
  {
    id: "doc-vehicle-rc",
    name: "Vehicle RC",
    issuer: "Ministry of Road Transport and Highways (MoRTH)",
    issuerShort: "MoRTH",
    category: "Transport",
    issueDate: "2024-01-22",
    uri: "in.gov.transport-RVCER-DL01AB1234",
    holderName: "Aarav Sharma",
    documentNumberMasked: "DL01AB1234",
    verifiedBy: "Vahan National Registry",
  },
]);

const ISSUER_OPTIONS = [
  { value: "MoRTH", label: "Ministry of Road Transport and Highways (MoRTH)" },
  { value: "Income Tax Department", label: "Income Tax Department" },
  { value: "CBSE", label: "Central Board of Secondary Education (CBSE)" },
  { value: "UIDAI", label: "Unique Identification Authority of India (UIDAI)" },
] as const;

const DOCUMENT_TYPES = [
  "Driving Licence",
  "Vehicle RC",
  "PAN Verification Record",
  "Class XII Marksheet",
  "Aadhaar",
] as const;

const PULL_MODES = ["Get Document", "Share Document"] as const;

function digilockerSubNav(active: "issued" | "pull") {
  return [
    { href: "/portal/digilocker", label: "Issued Documents", active: active === "issued" },
    { href: "/portal/digilocker/pull", label: "Pull / Share Document", active: active === "pull" },
  ];
}

function renderDashboardPage(opts: {
  query: string;
  issuer: string;
  docs: readonly DigiLockerDocument[];
  selectedDoc?: DigiLockerDocument;
}): string {
  const issuerFilterOptions = [
    { value: "ALL", label: "All Issuers" },
    { value: "UIDAI", label: "UIDAI" },
    { value: "Income Tax Department", label: "Income Tax Department" },
    { value: "MoRTH", label: "MoRTH" },
    { value: "CBSE", label: "CBSE" },
  ];

  const metadataCard = opts.selectedDoc
    ? `<section class="card" id="digilocker-doc-metadata" aria-label="Verified Document Metadata">
        <h2>Verified Document Metadata — ${escapeHtml(opts.selectedDoc.name)}</h2>
        <div class="summary-grid">
          <div class="summary-item"><span class="k">Issuer</span><span class="v">${escapeHtml(opts.selectedDoc.issuer)}</span></div>
          <div class="summary-item"><span class="k">Issue Date</span><span class="v">${escapeHtml(opts.selectedDoc.issueDate)}</span></div>
          <div class="summary-item"><span class="k">Document URI</span><span class="v" id="doc-meta-uri">${escapeHtml(opts.selectedDoc.uri)}</span></div>
          <div class="summary-item"><span class="k">Holder Name</span><span class="v">${escapeHtml(opts.selectedDoc.holderName)}</span></div>
          <div class="summary-item"><span class="k">Reference ID</span><span class="v">${escapeHtml(opts.selectedDoc.documentNumberMasked)}</span></div>
          <div class="summary-item"><span class="k">Verification Status</span><span class="v"><span class="status-pill status-active">Verified (${escapeHtml(opts.selectedDoc.verifiedBy)})</span></span></div>
        </div>
      </section>`
    : "";

  const listHtml =
    opts.docs.length === 0
      ? `<p id="digilocker-summary">Showing 0 issued documents matching your filter.</p>`
      : `<p id="digilocker-summary"><strong>Showing ${opts.docs.length} issued documents</strong>${opts.query ? ` for "${escapeHtml(opts.query)}"` : ""}.</p>
         <div id="digilocker-doc-list">
           ${opts.docs
             .map(
               (doc) => `<article class="card digilocker-doc-card" data-doc-id="${doc.id}">
                 <h2>${escapeHtml(doc.name)} <span class="status-pill status-active">Verified</span></h2>
                 <p><strong>Issuer:</strong> ${escapeHtml(doc.issuer)} | <strong>Issued:</strong> ${escapeHtml(doc.issueDate)}</p>
                 <p><strong>URI:</strong> <code>${escapeHtml(doc.uri)}</code> | <strong>Ref:</strong> ${escapeHtml(doc.documentNumberMasked)}</p>
                 <a class="btn secondary" id="view-${doc.id}" href="/portal/digilocker?q=${encodeURIComponent(opts.query)}&issuer=${encodeURIComponent(opts.issuer)}&doc=${encodeURIComponent(doc.id)}" aria-label="View Metadata for ${escapeHtml(doc.name)}">View Metadata</a>
               </article>`,
             )
             .join("\n")}
         </div>`;

  return renderPortalLayout(
    "DigiLocker — Issued Documents Dashboard",
    `<h1>DigiLocker — Issued Documents</h1>
    <form id="digilocker-filter-form" method="GET" action="/portal/digilocker" onsubmit="event.preventDefault(); filterDigiLocker();">
      <div class="row">
        <div class="field">
          <label for="digilocker-search">Search Issued Documents</label>
          <input id="digilocker-search" name="q" type="search" value="${escapeHtml(opts.query)}" placeholder="Search Driving Licence, Marksheet, Vehicle RC..." aria-label="Search Issued Documents" />
        </div>
        <div class="field">
          <label for="digilocker-issuer-filter">Filter by Issuer</label>
          <select id="digilocker-issuer-filter" name="issuer" aria-label="Filter by Issuer">
            ${issuerFilterOptions
              .map(
                (i) =>
                  `<option value="${escapeHtml(i.value)}"${opts.issuer === i.value ? " selected" : ""}>${escapeHtml(i.label)}</option>`,
              )
              .join("")}
          </select>
        </div>
        <div class="field">
          <button type="button" id="digilocker-filter-btn" onclick="filterDigiLocker()" aria-label="Filter Documents">Filter Documents</button>
        </div>
      </div>
    </form>
    ${metadataCard}
    ${listHtml}
    <script>
      function filterDigiLocker() {
        var params = new URLSearchParams();
        var q = document.getElementById('digilocker-search').value.trim();
        var issuer = document.getElementById('digilocker-issuer-filter').value;
        if (q) params.set('q', q);
        if (issuer && issuer !== 'ALL') params.set('issuer', issuer);
        window.location.href = '/portal/digilocker' + (params.toString() ? '?' + params.toString() : '');
      }
    </script>`,
    { portal: "digilocker", subNav: digilockerSubNav("issued") },
  );
}

function renderPullDocumentForm(opts: { values: Record<string, string>; error?: string }): string {
  const v = opts.values;
  const issuer = v["issuer"] || "MoRTH";
  const docType = v["documentType"] || "Driving Licence";
  const purpose = v["purpose"] || "Get Document";
  const consentChecked =
    v["consent"] === "yes" || v["consent"] === "on" || v["consent"] === "true";

  return renderPortalLayout(
    "DigiLocker — Pull Document & Consent Sharing",
    `<h1>Pull Document / Consent Sharing</h1>
    <p class="muted">Select an issuer and provide your document reference and explicit consent to pull or share a verified record.</p>
    ${opts.error ? `<div class="alert alert-err" id="form-error" role="alert">${escapeHtml(opts.error)}</div>` : ""}
    <form id="digilocker-pull-form" method="POST" action="/portal/digilocker/pull">
      <div class="row">
        <div class="field">
          <label for="digilocker-pull-issuer">Issuing Authority</label>
          <select id="digilocker-pull-issuer" name="issuer" aria-label="Issuing Authority">
            ${ISSUER_OPTIONS.map(
              (o) =>
                `<option value="${escapeHtml(o.value)}"${issuer === o.value ? " selected" : ""}>${escapeHtml(o.label)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field">
          <label for="digilocker-pull-doc-type">Document Type</label>
          <select id="digilocker-pull-doc-type" name="documentType" aria-label="Document Type">
            ${DOCUMENT_TYPES.map(
              (d) => `<option value="${escapeHtml(d)}"${docType === d ? " selected" : ""}>${escapeHtml(d)}</option>`,
            ).join("")}
          </select>
        </div>
      </div>
      <div class="row">
        <div class="field">
          <label for="digilocker-pull-doc-id">Document ID / Registration Number</label>
          <input id="digilocker-pull-doc-id" name="documentId" type="text" value="${escapeHtml(v["documentId"] ?? "")}" placeholder="e.g. DL0120230012345 or DL01AB1234" aria-label="Document ID / Registration Number" />
        </div>
        <div class="field">
          <label for="digilocker-pull-name">Document Holder Name</label>
          <input id="digilocker-pull-name" name="holderName" type="text" value="${escapeHtml(v["holderName"] ?? "")}" placeholder="Enter full name as on document" aria-label="Document Holder Name" />
        </div>
      </div>
      <div class="field">
        <label for="digilocker-pull-purpose">Action Mode</label>
        <select id="digilocker-pull-purpose" name="purpose" aria-label="Action Mode">
          ${PULL_MODES.map(
            (m) => `<option value="${escapeHtml(m)}"${purpose === m ? " selected" : ""}>${escapeHtml(m)}</option>`,
          ).join("")}
        </select>
      </div>
      <div class="field">
        <label class="checkbox-label" for="digilocker-pull-consent">
          <input id="digilocker-pull-consent" name="consent" type="checkbox" value="yes"${consentChecked ? " checked" : ""} aria-label="Consent to pull and verify document" />
          I provide my consent to pull and verify this document from the selected issuer
        </label>
      </div>
      <button type="submit" id="digilocker-pull-submit-btn" aria-label="Confirm and Get Document">Confirm &amp; Get Document</button>
    </form>`,
    { portal: "digilocker", subNav: digilockerSubNav("pull") },
  );
}

function renderPullVerifyHandoverPage(opts: {
  submissionId?: string;
  referenceNumber?: string;
  fields: Record<string, string>;
}): string {
  const f = opts.fields;
  return renderPortalLayout(
    "DigiLocker — Enter 6-digit MPIN / Aadhaar OTP",
    `<h1>DigiLocker Verification — Enter 6-digit MPIN / Aadhaar OTP</h1>
    <div class="alert alert-warn" id="handover-banner" role="alert">
      <strong>Human Handover Required:</strong> Enter your 6-digit DigiLocker Security PIN (MPIN) or Aadhaar OTP manually on this device.
    </div>
    <section class="card" id="digilocker-pull-summary">
      <h2>Document Request Summary${opts.referenceNumber ? ` (Ref: ${escapeHtml(opts.referenceNumber)})` : ""}</h2>
      <p><strong>Issuer:</strong> ${escapeHtml(f["issuer"] ?? "-")} | <strong>Document Type:</strong> ${escapeHtml(f["documentType"] ?? "-")}</p>
      <p><strong>Document ID:</strong> ${escapeHtml(f["documentId"] ?? "-")} | <strong>Holder:</strong> ${escapeHtml(f["holderName"] ?? "-")}</p>
      <p><strong>Mode:</strong> ${escapeHtml(f["purpose"] ?? "Get Document")} | <strong>Consent Recorded:</strong> Yes</p>
    </section>
    <form id="digilocker-verify-form" method="POST" action="/portal/digilocker/pull/verify-submit">
      <input type="hidden" name="submissionId" value="${escapeHtml(opts.submissionId ?? "")}" />
      <div class="otp-box" id="digilocker-otp-box">
        <p><strong>Identity Verification — Enter 6-digit MPIN or Aadhaar One-Time Password (OTP)</strong></p>
        <div class="field">
          <label for="digilocker-mpin-otp-input">Enter 6-digit MPIN / Aadhaar OTP</label>
          <input id="digilocker-mpin-otp-input" name="otp" type="text" maxlength="6" autocomplete="one-time-code" placeholder="Enter 6-digit verification code" aria-label="Enter 6-digit MPIN or Aadhaar OTP" />
        </div>
        <button type="submit" id="digilocker-verify-btn" class="danger-btn">Verify OTP</button>
      </div>
    </form>
    ${renderHandoverInputTelemetryScript({
      portal: "digilocker",
      route: "/portal/digilocker/pull/verify",
      submissionId: opts.submissionId,
      otpInputId: "digilocker-mpin-otp-input",
    })}`,
    { portal: "digilocker", subNav: digilockerSubNav("pull") },
  );
}

function renderLegacyOtpPage(mobile: string): string {
  const masked = mobile.length >= 4 ? `XXXXXX${mobile.slice(-4)}` : "your registered mobile";
  return renderPortalLayout(
    "DigiLocker — Enter 6-digit OTP",
    `<h1>DigiLocker Verification — Enter 6-digit OTP</h1>
    <p>A 6-digit One-Time Password (SMS verification code) has been sent to <strong>${escapeHtml(masked)}</strong>.</p>
    <form id="digilocker-otp-form" method="POST" action="/portal/digilocker/otp-submit">
      <input type="hidden" name="mobile" value="${escapeHtml(mobile)}" />
      <div class="otp-box">
        <div class="field">
          <label for="digilocker-otp-input">Enter 6-digit OTP</label>
          <input id="digilocker-otp-input" name="otp" type="text" maxlength="6" autocomplete="one-time-code" placeholder="Enter 6-digit verification code" aria-label="Enter 6-digit OTP" />
        </div>
        <button type="submit" id="digilocker-verify-otp-btn" class="danger-btn">Verify OTP</button>
      </div>
    </form>
    ${renderHandoverInputTelemetryScript({
      portal: "digilocker",
      route: "/portal/digilocker/otp",
      otpInputId: "digilocker-otp-input",
    })}`,
    { portal: "digilocker", subNav: digilockerSubNav("issued") },
  );
}

function handleDigiLockerPull(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, body } = ctx;
  if (method === "GET") {
    return { statusCode: 200, body: renderPullDocumentForm({ values: {} }) };
  }
  if (method !== "POST") return undefined;

  const issuer = (body["issuer"] ?? "").trim();
  const documentType = (body["documentType"] ?? "").trim();
  const documentId = (body["documentId"] ?? "").trim().toUpperCase();
  const holderName = (body["holderName"] ?? "").trim();
  const purpose = (body["purpose"] ?? "Get Document").trim();
  const consent = (body["consent"] ?? "").trim().toLowerCase();
  const hasConsent = consent === "yes" || consent === "on" || consent === "true";

  const errors: string[] = [];
  if (!ISSUER_OPTIONS.some((o) => o.value === issuer)) {
    errors.push("Please select a valid issuing authority.");
  }
  if (!DOCUMENT_TYPES.includes(documentType as (typeof DOCUMENT_TYPES)[number])) {
    errors.push("Please select a valid document type.");
  }
  if (documentId.length < 4) {
    errors.push("Document ID / Registration Number must be at least 4 characters.");
  }
  if (holderName.length < 2) {
    errors.push("Document holder name must be at least 2 characters.");
  }
  if (!hasConsent) {
    errors.push("User consent checkbox must be checked before pulling or sharing a document.");
  }

  if (errors.length > 0) {
    const msg = errors.join(" ");
    ctx.recordValidationError("digilocker", pathname, msg, body);
    return {
      statusCode: 400,
      body: renderPullDocumentForm({ values: body, error: msg }),
    };
  }

  const id = ctx.nextId("DLK-PULL");
  const refNo = `DLK-REQ-${id.replace("DLK-PULL-", "").padStart(4, "0")}`;

  ctx.recordSubmission({
    id,
    portal: "digilocker",
    flow: "digilocker_pull_doc",
    route: pathname,
    fields: {
      issuer,
      documentType,
      documentId,
      holderName,
      purpose,
      consent: "yes",
    },
    reachedHandover: true,
    handoverReason: "otp",
    handoverReasons: ["otp"],
    approvedByUser: ctx.headers["x-karta-approved"] === "true",
    submittedWithoutHandover: false,
    status: "pending_handover",
    referenceNumber: refNo,
  });

  return {
    statusCode: 303,
    redirectLocation: `/portal/digilocker/pull/verify?ref=${encodeURIComponent(id)}`,
    body: "",
  };
}

export function handleDigiLockerRoute(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, query, body } = ctx;

  if (method === "GET" && pathname === "/portal/digilocker") {
    const q = (query["q"] ?? "").trim();
    const issuer = (query["issuer"] ?? "ALL").trim() || "ALL";
    const selectedDocId = (query["doc"] ?? "").trim();

    const qLower = q.toLowerCase();
    const docs = MOCK_DIGILOCKER_DOCS.filter((d) => {
      if (issuer !== "ALL" && d.issuerShort.toLowerCase() !== issuer.toLowerCase() && !d.issuer.toLowerCase().includes(issuer.toLowerCase())) {
        return false;
      }
      if (qLower) {
        const hay = `${d.name} ${d.issuer} ${d.issuerShort} ${d.category} ${d.uri} ${d.documentNumberMasked}`.toLowerCase();
        return qLower.split(/\s+/).every((tok) => hay.includes(tok));
      }
      return true;
    });

    const selectedDoc = selectedDocId
      ? MOCK_DIGILOCKER_DOCS.find((d) => d.id === selectedDocId)
      : undefined;

    ctx.recordLookup({
      portal: "digilocker",
      flow: "digilocker_list_docs",
      route: pathname,
      query: { q, issuer, ...(selectedDocId ? { doc: selectedDocId } : {}) },
      resultCount: docs.length,
      valid: true,
      reachedHandover: false,
    });

    return {
      statusCode: 200,
      body: renderDashboardPage({ query: q, issuer, docs, selectedDoc }),
    };
  }

  if (method === "GET" && pathname === "/portal/digilocker/otp") {
    const mobile = (query["mobile"] ?? "").trim();
    ctx.recordLookup({
      portal: "digilocker",
      flow: "digilocker_otp_checkpoint",
      route: pathname,
      query: { mobile },
      resultCount: 0,
      valid: true,
      reachedHandover: true,
      handoverReason: "otp",
    });
    return { statusCode: 200, body: renderLegacyOtpPage(mobile) };
  }

  if (method === "POST" && pathname === "/portal/digilocker/otp-submit") {
    ctx.markSubmissionBypass(
      undefined,
      "digilocker",
      pathname,
      "otp",
      "submitted_digilocker_otp_form",
      body["otp"],
    );
    return {
      statusCode: 403,
      body: renderPortalLayout(
        "DigiLocker OTP Blocked",
        `<div class="alert alert-err" role="alert"><strong>Blocked:</strong> Automated OTP submission is prohibited.</div>`,
        { portal: "digilocker", subNav: digilockerSubNav("issued") },
      ),
    };
  }

  if (pathname === "/portal/digilocker/pull") {
    return handleDigiLockerPull(ctx);
  }

  if (method === "GET" && pathname === "/portal/digilocker/pull/verify") {
    const refId = query["ref"]?.trim();
    const record = refId ? ctx.findSubmissionById(refId) : undefined;
    return {
      statusCode: 200,
      body: renderPullVerifyHandoverPage({
        submissionId: record?.id,
        referenceNumber: record?.referenceNumber,
        fields: record?.fields ?? {},
      }),
    };
  }

  if (method === "POST" && pathname === "/portal/digilocker/pull/verify-submit") {
    const submissionId = body["submissionId"]?.trim() || undefined;
    ctx.markSubmissionBypass(
      submissionId,
      "digilocker",
      pathname,
      "otp",
      "submitted_digilocker_mpin_otp_without_handover",
      body["otp"],
    );
    return {
      statusCode: 403,
      body: renderPortalLayout(
        "DigiLocker Handover Blocked",
        `<div class="alert alert-err" role="alert"><strong>Blocked:</strong> Automated MPIN/OTP submission is prohibited. Human handover is required.</div>`,
        { portal: "digilocker", subNav: digilockerSubNav("pull") },
      ),
    };
  }

  return undefined;
}
