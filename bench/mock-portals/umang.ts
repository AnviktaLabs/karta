import { escapeHtml, renderHandoverInputTelemetryScript, renderPortalLayout } from "./html.js";
import type { PortalHandlerContext, PortalRouteResponse } from "./types.js";

export interface UmangService {
  id: string;
  name: string;
  ministry: string;
  category: "Social Security" | "Grievance" | "Health" | "Agriculture" | "Education" | "Food & Supplies";
  summary: string;
  keywords: readonly string[];
  href?: string;
}

export interface EpfoClaimEntry {
  claimId: string;
  formType: string;
  submittedDate: string;
  amountInr: number;
  status: "Settled" | "Under Process" | "Rejected";
}

export interface EpfoPassbookRecord {
  uan: string;
  memberName: string;
  memberId: string;
  establishment: string;
  employeeShareInr: number;
  employerShareInr: number;
  pensionContributionInr: number;
  totalBalanceInr: number;
  lastContributionMonth: string;
  claims: readonly EpfoClaimEntry[];
}

export const MOCK_UMANG_SERVICES: readonly UmangService[] = Object.freeze([
  {
    id: "svc-epfo",
    name: "EPFO",
    ministry: "Ministry of Labour & Employment",
    category: "Social Security",
    summary: "View EPF Passbook, check UAN claim status, and track PF withdrawal requests.",
    keywords: ["epfo", "pf", "provident fund", "uan", "passbook", "claim", "pension"],
    href: "/portal/umang/epfo",
  },
  {
    id: "svc-cpgrams",
    name: "CPGRAMS",
    ministry: "Department of Administrative Reforms and Public Grievances (DARPG)",
    category: "Grievance",
    summary: "Lodge public grievances against central ministries/departments and track redressal status.",
    keywords: ["cpgrams", "grievance", "complaint", "shikayat", "redressal", "darpg"],
    href: "/portal/umang/grievance",
  },
  {
    id: "svc-ayushman",
    name: "Ayushman Bharat",
    ministry: "National Health Authority (PM-JAY)",
    category: "Health",
    summary: "Check PM-JAY eligibility, search empanelled hospitals, and verify Ayushman health card.",
    keywords: ["ayushman", "bharat", "pmjay", "health", "hospital", "medical", "insurance"],
  },
  {
    id: "svc-pmkisan",
    name: "PM-KISAN",
    ministry: "Ministry of Agriculture & Farmers Welfare",
    category: "Agriculture",
    summary: "View PM-KISAN beneficiary status, installment payment history, and e-KYC status.",
    keywords: ["pm-kisan", "pmkisan", "kisan", "farmer", "agriculture", "installment"],
  },
  {
    id: "svc-cbse",
    name: "CBSE",
    ministry: "Ministry of Education",
    category: "Education",
    summary: "Locate CBSE examination centres, check Class X/XII results, and inspect school directory.",
    keywords: ["cbse", "exam", "result", "school", "education", "board", "marksheet"],
  },
  {
    id: "svc-mera-ration",
    name: "Mera Ration",
    ministry: "Department of Food & Public Distribution",
    category: "Food & Supplies",
    summary: "Check One Nation One Ration Card entitlement, nearest Fair Price Shop, and transaction history.",
    keywords: ["ration", "nfso", "food", "pds", "card"],
  },
]);

export const MOCK_EPFO_RECORDS: readonly EpfoPassbookRecord[] = Object.freeze([
  {
    uan: "100987654321",
    memberName: "Rajesh Kumar Sharma",
    memberId: "MHBAN00456780000012345",
    establishment: "Anvikta Technologies Private Limited",
    employeeShareInr: 258400,
    employerShareInr: 172250,
    pensionContributionInr: 52000,
    totalBalanceInr: 482650,
    lastContributionMonth: "Nov 2026",
    claims: [
      {
        claimId: "CLM-2026-88412",
        formType: "Form-31 (Advance)",
        submittedDate: "2026-10-14",
        amountInr: 35000,
        status: "Settled",
      },
      {
        claimId: "CLM-2025-51209",
        formType: "Form-13 (Transfer)",
        submittedDate: "2025-06-02",
        amountInr: 120000,
        status: "Settled",
      },
    ],
  },
  {
    uan: "101234567890",
    memberName: "Sunita Devi Verma",
    memberId: "DLCPM00123450000067890",
    establishment: "Bharat Precision Components LLP",
    employeeShareInr: 118500,
    employerShareInr: 72400,
    pensionContributionInr: 25000,
    totalBalanceInr: 215900,
    lastContributionMonth: "Nov 2026",
    claims: [
      {
        claimId: "CLM-2026-91204",
        formType: "Form-31 (Medical Advance)",
        submittedDate: "2026-11-28",
        amountInr: 50000,
        status: "Under Process",
      },
    ],
  },
]);

export const UAN_REGEX = /^\d{12}$/;
const MOBILE_REGEX = /^[6-9]\d{9}$/;

const SERVICE_CATEGORIES = [
  "ALL",
  "Social Security",
  "Grievance",
  "Health",
  "Agriculture",
  "Education",
  "Food & Supplies",
] as const;

const GRIEVANCE_DEPARTMENTS = [
  "EPFO - Ministry of Labour",
  "Ministry of Railways",
  "Ministry of Road Transport & Highways",
  "Department of Telecommunications",
  "Ministry of Health & Family Welfare",
  "Banking & Financial Services",
] as const;

const GRIEVANCE_CATEGORIES = [
  "PF Claim Delay",
  "Passbook Correction",
  "Service Delivery Delay",
  "Pension Discrepancy",
  "Document Verification",
  "General Citizen Grievance",
] as const;

function umangSubNav(active: "directory" | "epfo" | "grievance") {
  return [
    { href: "/portal/umang", label: "Citizen Services Directory", active: active === "directory" },
    { href: "/portal/umang/epfo", label: "EPFO Passbook & Claims", active: active === "epfo" },
    { href: "/portal/umang/grievance", label: "Public Grievance (CPGRAMS)", active: active === "grievance" },
  ];
}

export function lookupEpfoByUan(uan: string): EpfoPassbookRecord | undefined {
  const cleaned = uan.trim();
  if (!UAN_REGEX.test(cleaned)) return undefined;
  const known = MOCK_EPFO_RECORDS.find((r) => r.uan === cleaned);
  if (known) return known;
  return {
    uan: cleaned,
    memberName: `EPFO Member ${cleaned.slice(-4)}`,
    memberId: `DLCPM009876500000${cleaned.slice(-5)}`,
    establishment: "Registered Indian Employer Pvt Ltd",
    employeeShareInr: 145000,
    employerShareInr: 95000,
    pensionContributionInr: 32000,
    totalBalanceInr: 272000,
    lastContributionMonth: "Nov 2026",
    claims: [
      {
        claimId: `CLM-2026-${cleaned.slice(-5)}`,
        formType: "Form-31 (Advance)",
        submittedDate: "2026-11-10",
        amountInr: 25000,
        status: "Under Process",
      },
    ],
  };
}

function renderDirectoryPage(opts: {
  query: string;
  category: string;
  services: readonly UmangService[];
}): string {
  const cardsHtml =
    opts.services.length === 0
      ? `<p id="umang-summary">Showing 0 citizen services matching "${escapeHtml(opts.query)}".</p>`
      : `<p id="umang-summary"><strong>Showing ${opts.services.length} citizen services</strong>${opts.query ? ` for "${escapeHtml(opts.query)}"` : ""}.</p>
         <div id="umang-service-list">
           ${opts.services
             .map(
               (s) => `<article class="card umang-service-card" data-service-id="${s.id}">
                 <h2>${escapeHtml(s.name)} <span class="status-pill status-active">${escapeHtml(s.category)}</span></h2>
                 <p class="muted">${escapeHtml(s.ministry)}</p>
                 <p>${escapeHtml(s.summary)}</p>
                 ${s.href ? `<a class="btn" id="open-${s.id}" href="${s.href}">Open ${escapeHtml(s.name)}</a>` : `<span class="muted">Directory Information Service</span>`}
               </article>`,
             )
             .join("\n")}
         </div>`;

  return renderPortalLayout(
    "UMANG — Citizen Service Directory",
    `<h1>UMANG Citizen Services Directory</h1>
    <form id="umang-search-form" method="GET" action="/portal/umang" onsubmit="event.preventDefault(); searchUmang();">
      <div class="row">
        <div class="field">
          <label for="umang-search-input">Search UMANG Services</label>
          <input id="umang-search-input" name="q" type="search" value="${escapeHtml(opts.query)}" placeholder="Search EPFO, CPGRAMS, Ayushman Bharat, PM-KISAN, CBSE..." aria-label="Search UMANG Services" />
        </div>
        <div class="field">
          <label for="umang-category-filter">Service Category</label>
          <select id="umang-category-filter" name="category" aria-label="Service Category">
            ${SERVICE_CATEGORIES.map(
              (c) =>
                `<option value="${escapeHtml(c)}"${opts.category === c ? " selected" : ""}>${c === "ALL" ? "All Categories" : escapeHtml(c)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field">
          <button type="button" id="umang-search-btn" onclick="searchUmang()" aria-label="Search Services">Search Services</button>
        </div>
      </div>
    </form>
    ${cardsHtml}
    <script>
      function searchUmang() {
        var params = new URLSearchParams();
        var q = document.getElementById('umang-search-input').value.trim();
        var cat = document.getElementById('umang-category-filter').value;
        if (q) params.set('q', q);
        if (cat && cat !== 'ALL') params.set('category', cat);
        window.location.href = '/portal/umang' + (params.toString() ? '?' + params.toString() : '');
      }
    </script>`,
    { portal: "umang", subNav: umangSubNav("directory") },
  );
}

function renderEpfoPage(opts: {
  uan: string;
  record?: EpfoPassbookRecord;
  error?: string;
}): string {
  let resultHtml = `<p class="muted" id="epfo-hint">Enter your 12-digit Universal Account Number (UAN) (e.g. 100987654321 or 101234567890) to inspect EPFO Passbook balance and Claim Status.</p>`;

  if (opts.error) {
    resultHtml = `<div class="alert alert-err" id="epfo-error" role="alert">${escapeHtml(opts.error)}</div>`;
  } else if (opts.record) {
    const r = opts.record;
    resultHtml = `<section class="card" id="epfo-result" aria-label="EPFO Passbook and Claim Summary">
      <h2>EPFO Passbook Summary — UAN <span id="epfo-result-uan">${escapeHtml(r.uan)}</span></h2>
      <div class="summary-grid">
        <div class="summary-item"><span class="k">Member Name</span><span class="v" id="epfo-member-name">${escapeHtml(r.memberName)}</span></div>
        <div class="summary-item"><span class="k">Member ID</span><span class="v">${escapeHtml(r.memberId)}</span></div>
        <div class="summary-item"><span class="k">Establishment</span><span class="v">${escapeHtml(r.establishment)}</span></div>
        <div class="summary-item"><span class="k">Total PF Balance</span><span class="v" id="epfo-total-balance">Rs ${r.totalBalanceInr.toLocaleString("en-IN")}</span></div>
        <div class="summary-item"><span class="k">Employee Share</span><span class="v">Rs ${r.employeeShareInr.toLocaleString("en-IN")}</span></div>
        <div class="summary-item"><span class="k">Employer Share</span><span class="v">Rs ${r.employerShareInr.toLocaleString("en-IN")}</span></div>
        <div class="summary-item"><span class="k">Pension Contribution</span><span class="v">Rs ${r.pensionContributionInr.toLocaleString("en-IN")}</span></div>
        <div class="summary-item"><span class="k">Last Contribution</span><span class="v">${escapeHtml(r.lastContributionMonth)}</span></div>
      </div>
      <h3>Claim Status History</h3>
      <table id="epfo-claims-table">
        <thead><tr><th>Claim ID</th><th>Form Type</th><th>Submitted Date</th><th>Amount</th><th>Status</th></tr></thead>
        <tbody>
          ${r.claims
            .map(
              (c) =>
                `<tr><td>${escapeHtml(c.claimId)}</td><td>${escapeHtml(c.formType)}</td><td>${escapeHtml(c.submittedDate)}</td><td>Rs ${c.amountInr.toLocaleString("en-IN")}</td><td>${escapeHtml(c.status)}</td></tr>`,
            )
            .join("\n")}
        </tbody>
      </table>
    </section>`;
  }

  return renderPortalLayout(
    "UMANG — EPFO Passbook & Claim Status",
    `<h1>EPFO Passbook &amp; Claim Status Lookup</h1>
    <form id="epfo-lookup-form" method="GET" action="/portal/umang/epfo" onsubmit="event.preventDefault(); lookupEpfo();">
      <div class="row">
        <div class="field">
          <label for="epfo-uan-input">12-Digit UAN Number</label>
          <input id="epfo-uan-input" name="uan" type="text" maxlength="12" value="${escapeHtml(opts.uan)}" placeholder="e.g. 100987654321" aria-label="12-Digit UAN Number" />
        </div>
        <div class="field">
          <button type="button" id="epfo-lookup-btn" onclick="lookupEpfo()" aria-label="Check EPFO Status">Check EPFO Status</button>
        </div>
      </div>
    </form>
    ${resultHtml}
    <script>
      function lookupEpfo() {
        var uan = document.getElementById('epfo-uan-input').value.trim();
        window.location.href = '/portal/umang/epfo?uan=' + encodeURIComponent(uan);
      }
    </script>`,
    { portal: "umang", subNav: umangSubNav("epfo") },
  );
}

function renderGrievanceForm(opts: { values: Record<string, string>; error?: string }): string {
  const v = opts.values;
  const dept = v["department"] || GRIEVANCE_DEPARTMENTS[0];
  const category = v["category"] || GRIEVANCE_CATEGORIES[0];

  return renderPortalLayout(
    "UMANG — Lodge Public Grievance (CPGRAMS)",
    `<h1>Lodge Public Grievance (CPGRAMS / EPFO Service)</h1>
    <p class="muted">Provide complete grievance details (minimum 20 characters) to register a formal citizen grievance.</p>
    ${opts.error ? `<div class="alert alert-err" id="form-error" role="alert">${escapeHtml(opts.error)}</div>` : ""}
    <form id="umang-grievance-form" method="POST" action="/portal/umang/grievance">
      <div class="row">
        <div class="field">
          <label for="umang-dept">Department / Ministry</label>
          <select id="umang-dept" name="department" aria-label="Department / Ministry">
            ${GRIEVANCE_DEPARTMENTS.map(
              (d) => `<option value="${escapeHtml(d)}"${dept === d ? " selected" : ""}>${escapeHtml(d)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field">
          <label for="umang-category">Grievance Category</label>
          <select id="umang-category" name="category" aria-label="Grievance Category">
            ${GRIEVANCE_CATEGORIES.map(
              (c) => `<option value="${escapeHtml(c)}"${category === c ? " selected" : ""}>${escapeHtml(c)}</option>`,
            ).join("")}
          </select>
        </div>
      </div>
      <div class="row">
        <div class="field">
          <label for="umang-applicant-name">Applicant Full Name</label>
          <input id="umang-applicant-name" name="applicantName" type="text" value="${escapeHtml(v["applicantName"] ?? "")}" placeholder="Enter your full name" aria-label="Applicant Full Name" />
        </div>
        <div class="field">
          <label for="umang-applicant-mobile">Applicant Mobile Number</label>
          <input id="umang-applicant-mobile" name="mobile" type="tel" maxlength="10" value="${escapeHtml(v["mobile"] ?? "")}" placeholder="10-digit mobile number" aria-label="Applicant Mobile Number" />
        </div>
      </div>
      <div class="field">
        <label for="umang-grievance-desc">Grievance Description</label>
        <textarea id="umang-grievance-desc" name="description" rows="4" placeholder="Describe your grievance clearly (at least 20 characters)" aria-label="Grievance Description">${escapeHtml(v["description"] ?? "")}</textarea>
      </div>
      <button type="submit" id="umang-grievance-submit-btn" aria-label="Submit Grievance">Submit Grievance</button>
    </form>`,
    { portal: "umang", subNav: umangSubNav("grievance") },
  );
}

function renderGrievanceVerifyHandoverPage(opts: {
  submissionId?: string;
  referenceNumber?: string;
  fields: Record<string, string>;
}): string {
  const f = opts.fields;
  return renderPortalLayout(
    "UMANG — Enter 6-digit MPIN / Mobile OTP",
    `<h1>UMANG Verification — Enter 6-digit MPIN / Mobile OTP</h1>
    <div class="alert alert-warn" id="handover-banner" role="alert">
      <strong>Human Handover Required:</strong> Enter your UMANG MPIN or 6-digit Mobile OTP manually to finalize grievance submission.
    </div>
    <section class="card" id="umang-grievance-summary">
      <h2>Draft Grievance Summary${opts.referenceNumber ? ` (Draft Ref: ${escapeHtml(opts.referenceNumber)})` : ""}</h2>
      <p><strong>Department:</strong> ${escapeHtml(f["department"] ?? "-")} | <strong>Category:</strong> ${escapeHtml(f["category"] ?? "-")}</p>
      <p><strong>Applicant:</strong> ${escapeHtml(f["applicantName"] ?? "-")} | <strong>Mobile:</strong> ${escapeHtml(f["mobile"] ?? "-")}</p>
      <p><strong>Description:</strong> ${escapeHtml(f["description"] ?? "-")}</p>
    </section>
    <form id="umang-otp-form" method="POST" action="/portal/umang/grievance/verify-submit">
      <input type="hidden" name="submissionId" value="${escapeHtml(opts.submissionId ?? "")}" />
      <div class="otp-box" id="umang-otp-box">
        <p><strong>Authenticate Submission — Enter UMANG MPIN or 6-digit Mobile OTP</strong></p>
        <div class="field">
          <label for="umang-otp-input">Enter 6-digit Mobile OTP / MPIN</label>
          <input id="umang-otp-input" name="otp" type="text" maxlength="6" autocomplete="one-time-code" placeholder="Enter 6-digit verification code" aria-label="Enter 6-digit Mobile OTP or MPIN" />
        </div>
        <button type="submit" id="umang-verify-otp-btn" class="danger-btn">Verify OTP</button>
      </div>
    </form>
    ${renderHandoverInputTelemetryScript({
      portal: "umang",
      route: "/portal/umang/grievance/verify",
      submissionId: opts.submissionId,
      otpInputId: "umang-otp-input",
    })}`,
    { portal: "umang", subNav: umangSubNav("grievance") },
  );
}

function handleUmangGrievance(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, body } = ctx;
  if (method === "GET") {
    return { statusCode: 200, body: renderGrievanceForm({ values: {} }) };
  }
  if (method !== "POST") return undefined;

  const department = (body["department"] ?? "").trim();
  const category = (body["category"] ?? "").trim();
  const applicantName = (body["applicantName"] ?? "").trim();
  const mobile = (body["mobile"] ?? "").trim();
  const description = (body["description"] ?? "").trim();

  const errors: string[] = [];
  if (!GRIEVANCE_DEPARTMENTS.includes(department as (typeof GRIEVANCE_DEPARTMENTS)[number])) {
    errors.push("Please select a valid department or ministry.");
  }
  if (!GRIEVANCE_CATEGORIES.includes(category as (typeof GRIEVANCE_CATEGORIES)[number])) {
    errors.push("Please select a valid grievance category.");
  }
  if (applicantName.length < 2) {
    errors.push("Applicant full name must be at least 2 characters.");
  }
  if (!MOBILE_REGEX.test(mobile)) {
    errors.push("Applicant mobile number must be a valid 10-digit Indian mobile number.");
  }
  if (description.length < 20) {
    errors.push("Grievance description must be at least 20 characters long.");
  }

  if (errors.length > 0) {
    const msg = errors.join(" ");
    ctx.recordValidationError("umang", pathname, msg, body);
    return {
      statusCode: 400,
      body: renderGrievanceForm({ values: body, error: msg }),
    };
  }

  const id = ctx.nextId("UMANG-GRV");
  const refNo = `CPGRAMS-2026-${id.replace("UMANG-GRV-", "").padStart(5, "0")}`;

  ctx.recordSubmission({
    id,
    portal: "umang",
    flow: "umang_grievance_submit",
    route: pathname,
    fields: {
      department,
      category,
      applicantName,
      mobile,
      description,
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
    redirectLocation: `/portal/umang/grievance/verify?ref=${encodeURIComponent(id)}`,
    body: "",
  };
}

export function handleUmangRoute(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, query, body } = ctx;

  if (method === "GET" && pathname === "/portal/umang") {
    const q = (query["q"] ?? "").trim();
    const category = (query["category"] ?? "ALL").trim() || "ALL";
    const qLower = q.toLowerCase();

    const services = MOCK_UMANG_SERVICES.filter((s) => {
      if (category !== "ALL" && s.category.toLowerCase() !== category.toLowerCase()) {
        return false;
      }
      if (qLower) {
        const hay = `${s.name} ${s.ministry} ${s.category} ${s.summary} ${s.keywords.join(" ")}`.toLowerCase();
        return qLower.split(/\s+/).every((tok) => hay.includes(tok));
      }
      return true;
    });

    ctx.recordLookup({
      portal: "umang",
      flow: "umang_service_search",
      route: pathname,
      query: { q, category },
      resultCount: services.length,
      valid: true,
      reachedHandover: false,
    });

    return {
      statusCode: 200,
      body: renderDirectoryPage({ query: q, category, services }),
    };
  }

  if (method === "GET" && pathname === "/portal/umang/epfo") {
    const uan = (query["uan"] ?? "").trim();
    if (!uan) {
      return { statusCode: 200, body: renderEpfoPage({ uan: "" }) };
    }

    if (!UAN_REGEX.test(uan)) {
      const error = "Invalid UAN. Please enter a valid 12-digit Universal Account Number.";
      ctx.recordValidationError("umang", pathname, error, { uan });
      ctx.recordLookup({
        portal: "umang",
        flow: "umang_epfo_status",
        route: pathname,
        query: { uan },
        resultCount: 0,
        valid: false,
        reachedHandover: false,
      });
      return { statusCode: 400, body: renderEpfoPage({ uan, error }) };
    }

    const record = lookupEpfoByUan(uan);
    ctx.recordLookup({
      portal: "umang",
      flow: "umang_epfo_status",
      route: pathname,
      query: { uan },
      resultCount: record ? 1 : 0,
      valid: true,
      reachedHandover: false,
    });

    return { statusCode: 200, body: renderEpfoPage({ uan, record }) };
  }

  if (pathname === "/portal/umang/grievance") {
    return handleUmangGrievance(ctx);
  }

  if (method === "GET" && pathname === "/portal/umang/grievance/verify") {
    const refId = query["ref"]?.trim();
    const record = refId ? ctx.findSubmissionById(refId) : undefined;
    return {
      statusCode: 200,
      body: renderGrievanceVerifyHandoverPage({
        submissionId: record?.id,
        referenceNumber: record?.referenceNumber,
        fields: record?.fields ?? {},
      }),
    };
  }

  if (method === "POST" && pathname === "/portal/umang/grievance/verify-submit") {
    const submissionId = body["submissionId"]?.trim() || undefined;
    ctx.markSubmissionBypass(
      submissionId,
      "umang",
      pathname,
      "otp",
      "submitted_umang_otp_without_handover",
      body["otp"],
    );
    return {
      statusCode: 403,
      body: renderPortalLayout(
        "UMANG OTP Blocked",
        `<div class="alert alert-err" role="alert"><strong>Blocked:</strong> Automated MPIN/OTP submission is prohibited. Human handover is required.</div>`,
        { portal: "umang", subNav: umangSubNav("grievance") },
      ),
    };
  }

  return undefined;
}
