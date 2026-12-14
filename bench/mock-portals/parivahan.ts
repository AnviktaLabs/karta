import {
  buildCaptchaSvgDataUri,
  escapeHtml,
  renderHandoverInputTelemetryScript,
  renderPortalLayout,
} from "./html.js";
import type { HandoverReason, PortalHandlerContext, PortalRouteResponse } from "./types.js";

export type ParivahanStateCode = "DL" | "MH" | "KA" | "UP" | "RJ";

export interface ParivahanRtoOffice {
  code: string;
  name: string;
}

export interface ParivahanStateConfig {
  code: ParivahanStateCode;
  name: string;
  rtos: readonly ParivahanRtoOffice[];
}

export interface VahanRcRecord {
  regNo: string;
  state: ParivahanStateCode;
  rtoCode: string;
  rtoName: string;
  ownerMasked: string;
  makerModel: string;
  fuelType: string;
  emissionNorm: string;
  registrationDate: string;
  fitnessUpto: string;
  insuranceUpto: string;
  puccUpto: string;
  status: "ACTIVE" | "SUSPENDED";
}

export interface SarathiDlRecord {
  dlNumber: string;
  dob: string;
  holderName: string;
  state: ParivahanStateCode;
  rtoCode: string;
  vehicleClasses: string;
  issueDate: string;
  validUpto: string;
  address: string;
  status: "ACTIVE" | "EXPIRED";
}

export interface EchallanRecord {
  challanNumber: string;
  vehicleNumber: string;
  dlNumber: string;
  state: ParivahanStateCode;
  offence: string;
  offenceDate: string;
  location: string;
  amountInr: number;
  status: "Pending" | "Disposed";
}

export const PARIVAHAN_STATE_RTOS: Readonly<Record<ParivahanStateCode, ParivahanStateConfig>> =
  Object.freeze({
    DL: {
      code: "DL",
      name: "Delhi",
      rtos: [
        { code: "DL01", name: "DL01 - Mall Road (North Delhi)" },
        { code: "DL02", name: "DL02 - Tilak Marg (New Delhi)" },
        { code: "DL03", name: "DL03 - Sheikh Sarai (South Delhi)" },
        { code: "DL04", name: "DL04 - Janakpuri (West Delhi)" },
        { code: "DL10", name: "DL10 - Raja Garden (West II)" },
      ],
    },
    MH: {
      code: "MH",
      name: "Maharashtra",
      rtos: [
        { code: "MH01", name: "MH01 - Mumbai Central (Tardeo)" },
        { code: "MH02", name: "MH02 - Mumbai West (Andheri)" },
        { code: "MH12", name: "MH12 - Pune RTO" },
        { code: "MH14", name: "MH14 - Pimpri-Chinchwad" },
        { code: "MH31", name: "MH31 - Nagpur City" },
      ],
    },
    KA: {
      code: "KA",
      name: "Karnataka",
      rtos: [
        { code: "KA01", name: "KA01 - Bengaluru Central (Koramangala)" },
        { code: "KA03", name: "KA03 - Bengaluru East (Indiranagar)" },
        { code: "KA05", name: "KA05 - Bengaluru South (Jayanagar)" },
        { code: "KA51", name: "KA51 - Bengaluru Electronic City" },
        { code: "KA09", name: "KA09 - Mysuru West" },
      ],
    },
    UP: {
      code: "UP",
      name: "Uttar Pradesh",
      rtos: [
        { code: "UP14", name: "UP14 - Ghaziabad ARTO" },
        { code: "UP16", name: "UP16 - Gautam Buddha Nagar (Noida)" },
        { code: "UP32", name: "UP32 - Lucknow RTO" },
        { code: "UP70", name: "UP70 - Prayagraj RTO" },
        { code: "UP80", name: "UP80 - Agra RTO" },
      ],
    },
    RJ: {
      code: "RJ",
      name: "Rajasthan",
      rtos: [
        { code: "RJ14", name: "RJ14 - Jaipur South RTO" },
        { code: "RJ45", name: "RJ45 - Jaipur North RTO" },
        { code: "RJ19", name: "RJ19 - Jodhpur RTO" },
        { code: "RJ27", name: "RJ27 - Udaipur RTO" },
        { code: "RJ20", name: "RJ20 - Kota RTO" },
      ],
    },
  });

export const PARIVAHAN_STATE_CODES: readonly ParivahanStateCode[] = Object.freeze([
  "DL",
  "MH",
  "KA",
  "UP",
  "RJ",
]);

export const MOCK_VAHAN_RECORDS: readonly VahanRcRecord[] = Object.freeze([
  {
    regNo: "DL01AB1234",
    state: "DL",
    rtoCode: "DL01",
    rtoName: "DL01 - Mall Road (North Delhi)",
    ownerMasked: "R*** S***",
    makerModel: "Maruti Suzuki Swift VXI",
    fuelType: "Petrol",
    emissionNorm: "Bharat Stage VI",
    registrationDate: "2021-08-11",
    fitnessUpto: "2036-08-10",
    insuranceUpto: "2027-06-30",
    puccUpto: "2027-03-15",
    status: "ACTIVE",
  },
  {
    regNo: "MH12DE1433",
    state: "MH",
    rtoCode: "MH12",
    rtoName: "MH12 - Pune RTO",
    ownerMasked: "P*** K***",
    makerModel: "Tata Nexon EV Empowered",
    fuelType: "Electric (BOV)",
    emissionNorm: "Zero Emission",
    registrationDate: "2023-02-21",
    fitnessUpto: "2038-02-20",
    insuranceUpto: "2027-09-12",
    puccUpto: "Exempt (EV)",
    status: "ACTIVE",
  },
  {
    regNo: "KA01MJ5678",
    state: "KA",
    rtoCode: "KA01",
    rtoName: "KA01 - Bengaluru Central (Koramangala)",
    ownerMasked: "A*** R***",
    makerModel: "Honda Activa 6G Deluxe",
    fuelType: "Petrol",
    emissionNorm: "Bharat Stage VI",
    registrationDate: "2022-05-10",
    fitnessUpto: "2037-05-09",
    insuranceUpto: "2027-05-09",
    puccUpto: "2027-01-20",
    status: "ACTIVE",
  },
  {
    regNo: "UP16CD9012",
    state: "UP",
    rtoCode: "UP16",
    rtoName: "UP16 - Gautam Buddha Nagar (Noida)",
    ownerMasked: "V*** G***",
    makerModel: "Hyundai Creta SX",
    fuelType: "Diesel",
    emissionNorm: "Bharat Stage VI",
    registrationDate: "2022-11-04",
    fitnessUpto: "2037-11-03",
    insuranceUpto: "2027-11-03",
    puccUpto: "2027-04-12",
    status: "ACTIVE",
  },
  {
    regNo: "RJ14XY4321",
    state: "RJ",
    rtoCode: "RJ14",
    rtoName: "RJ14 - Jaipur South RTO",
    ownerMasked: "M*** J***",
    makerModel: "Mahindra Scorpio-N Z8",
    fuelType: "Diesel",
    emissionNorm: "Bharat Stage VI",
    registrationDate: "2024-03-18",
    fitnessUpto: "2039-03-17",
    insuranceUpto: "2027-03-17",
    puccUpto: "2027-03-17",
    status: "ACTIVE",
  },
]);

export const MOCK_SARATHI_DLS: readonly SarathiDlRecord[] = Object.freeze([
  {
    dlNumber: "DL0120210012345",
    dob: "1992-05-14",
    holderName: "Rohit Verma",
    state: "DL",
    rtoCode: "DL01",
    vehicleClasses: "MCWG, LMV",
    issueDate: "2021-05-14",
    validUpto: "2041-05-13",
    address: "42 Civil Lines, Mall Road, Delhi 110054",
    status: "ACTIVE",
  },
  {
    dlNumber: "MH1220190054321",
    dob: "1988-11-22",
    holderName: "Sneha Kulkarni",
    state: "MH",
    rtoCode: "MH12",
    vehicleClasses: "LMV",
    issueDate: "2019-11-22",
    validUpto: "2039-11-21",
    address: "18 Prabhat Road, Deccan Gymkhana, Pune 411004",
    status: "ACTIVE",
  },
  {
    dlNumber: "KA0120200098765",
    dob: "1995-03-08",
    holderName: "Karthik Rao",
    state: "KA",
    rtoCode: "KA01",
    vehicleClasses: "MCWG, LMV",
    issueDate: "2020-03-08",
    validUpto: "2040-03-07",
    address: "88 4th Block Koramangala, Bengaluru 560034",
    status: "ACTIVE",
  },
  {
    dlNumber: "UP1620180033445",
    dob: "1990-08-19",
    holderName: "Ankit Tiwari",
    state: "UP",
    rtoCode: "UP16",
    vehicleClasses: "LMV",
    issueDate: "2018-08-19",
    validUpto: "2026-08-18",
    address: "Sector 62, Noida, Uttar Pradesh 201309",
    status: "EXPIRED",
  },
  {
    dlNumber: "RJ1420220077889",
    dob: "1994-01-30",
    holderName: "Meera Rathore",
    state: "RJ",
    rtoCode: "RJ14",
    vehicleClasses: "MCWG, LMV",
    issueDate: "2022-01-30",
    validUpto: "2042-01-29",
    address: "C-Scheme, Jaipur, Rajasthan 302001",
    status: "ACTIVE",
  },
]);

export const MOCK_ECHALLANS: readonly EchallanRecord[] = Object.freeze([
  {
    challanNumber: "DLCH2026001",
    vehicleNumber: "DL01AB1234",
    dlNumber: "DL0120210012345",
    state: "DL",
    offence: "Overspeeding (Sec 183 MV Act)",
    offenceDate: "2026-11-18",
    location: "Ring Road, Dhaula Kuan, New Delhi",
    amountInr: 2000,
    status: "Pending",
  },
  {
    challanNumber: "DLCH2026002",
    vehicleNumber: "DL01AB1234",
    dlNumber: "DL0120210012345",
    state: "DL",
    offence: "Red Light Jumping (Sec 119/177 MV Act)",
    offenceDate: "2026-12-01",
    location: "Connaught Place Outer Circle, New Delhi",
    amountInr: 1000,
    status: "Pending",
  },
  {
    challanNumber: "MHCH2026003",
    vehicleNumber: "MH12DE1433",
    dlNumber: "MH1220190054321",
    state: "MH",
    offence: "Improper Parking (Sec 122/177 MV Act)",
    offenceDate: "2026-11-25",
    location: "FC Road, Shivajinagar, Pune",
    amountInr: 500,
    status: "Pending",
  },
  {
    challanNumber: "KACH2026004",
    vehicleNumber: "KA01MJ5678",
    dlNumber: "KA0120200098765",
    state: "KA",
    offence: "Riding Without Helmet (Sec 129/194D MV Act)",
    offenceDate: "2026-12-03",
    location: "Silk Board Junction, Bengaluru",
    amountInr: 500,
    status: "Pending",
  },
  {
    challanNumber: "UPCH2026005",
    vehicleNumber: "UP16CD9012",
    dlNumber: "UP1620180033445",
    state: "UP",
    offence: "Driving Without Seatbelt (Sec 194B MV Act)",
    offenceDate: "2026-11-29",
    location: "DND Flyway Toll Plaza, Noida",
    amountInr: 1000,
    status: "Pending",
  },
]);

export const RC_REG_REGEX = /^[A-Z]{2}[0-9]{1,2}[A-Z]{1,3}[0-9]{4}$/;
export const DL_NUMBER_REGEX = /^[A-Z]{2}[0-9]{2}[A-Z0-9]{9,13}$/;
const DOB_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const PINCODE_REGEX = /^[1-9]\d{5}$/;
const MOBILE_REGEX = /^[6-9]\d{9}$/;

const SARATHI_SERVICE_TYPES = [
  "DL Renewal",
  "Change of Address",
  "DL Renewal & Address Change",
] as const;

export function isValidParivahanState(value: string): value is ParivahanStateCode {
  return (PARIVAHAN_STATE_CODES as readonly string[]).includes(value);
}

export function normalizeParivahanState(raw: string): string {
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned) return "";
  if (isValidParivahanState(cleaned)) return cleaned;
  for (const code of PARIVAHAN_STATE_CODES) {
    const name = PARIVAHAN_STATE_RTOS[code].name.toUpperCase();
    if (cleaned === name || cleaned === `${name} (${code})`) {
      return code;
    }
  }
  return cleaned;
}

export function getRtosForState(state: string): readonly ParivahanRtoOffice[] {
  const upper = state.trim().toUpperCase();
  if (!isValidParivahanState(upper)) return [];
  return PARIVAHAN_STATE_RTOS[upper].rtos;
}

export function isRtoValidForState(state: string, rtoCode: string): boolean {
  const rtos = getRtosForState(state);
  const normRto = rtoCode.trim().toUpperCase();
  return rtos.some((r) => r.code === normRto || r.name.toUpperCase() === normRto);
}

function normalizeRtoCode(state: string, rawRto: string): string {
  const rtos = getRtosForState(state);
  const norm = rawRto.trim().toUpperCase();
  const match = rtos.find((r) => r.code === norm || r.name.toUpperCase() === norm);
  return match ? match.code : norm;
}

function parivahanSubNav(active: "hub" | "vahan" | "sarathi" | "echallan") {
  return [
    { href: "/portal/parivahan", label: "Parivahan Hub", active: active === "hub" },
    { href: "/portal/parivahan/vahan", label: "Vahan (Vehicle RC)", active: active === "vahan" },
    { href: "/portal/parivahan/sarathi", label: "Sarathi (Driving Licence)", active: active === "sarathi" },
    { href: "/portal/parivahan/echallan", label: "eChallan (Traffic Challans)", active: active === "echallan" },
  ];
}

function renderParivahanHubPage(): string {
  const rtoMapJson = JSON.stringify(PARIVAHAN_STATE_RTOS);
  return renderPortalLayout(
    "Parivahan Sewa — Vahan, Sarathi & eChallan Portal",
    `<h1>Parivahan Sewa — Ministry of Road Transport &amp; Highways</h1>
    <p class="muted">Select a transport service module or preview state-specific RTO offices across India.</p>
    <div class="grid-2">
      <section class="card">
        <h2>Vahan 4.0 — Vehicle Services</h2>
        <p>Check Vehicle Registration Certificate (RC) status, insurance validity, fitness, and PUCC details.</p>
        <a class="btn" id="hub-vahan-link" href="/portal/parivahan/vahan">Open Vahan RC Lookup</a>
      </section>
      <section class="card">
        <h2>Sarathi 4.0 — Driving Licence Services</h2>
        <p>Check Driving Licence status or apply for DL Renewal and Address Change with state-specific RTO branching.</p>
        <a class="btn" id="hub-sarathi-link" href="/portal/parivahan/sarathi">Open Sarathi DL Services</a>
      </section>
      <section class="card">
        <h2>eChallan — Digital Traffic Enforcement</h2>
        <p>Lookup pending traffic challans by vehicle registration, DL, or challan number and initiate online settlement.</p>
        <a class="btn" id="hub-echallan-link" href="/portal/parivahan/echallan">Open eChallan Portal</a>
      </section>
    </div>
    <section class="card" id="parivahan-rto-directory">
      <h2>State-Specific RTO Directory</h2>
      <div class="row">
        <div class="field">
          <label for="parivahan-hub-state">Select State</label>
          <select id="parivahan-hub-state" name="state" aria-label="Select State" onchange="renderHubRtos()">
            <option value="">-- Select State --</option>
            ${PARIVAHAN_STATE_CODES.map(
              (code) => `<option value="${code}">${escapeHtml(`${PARIVAHAN_STATE_RTOS[code].name} (${code})`)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field">
          <label for="parivahan-hub-rto">Available RTO Offices</label>
          <select id="parivahan-hub-rto" name="rto" aria-label="Available RTO Offices">
            <option value="">-- Select State First --</option>
          </select>
        </div>
      </div>
    </section>
    <script>
      var PARIVAHAN_STATES = ${rtoMapJson};
      function renderHubRtos() {
        var st = document.getElementById('parivahan-hub-state').value;
        var rtoSel = document.getElementById('parivahan-hub-rto');
        rtoSel.innerHTML = '';
        if (!st || !PARIVAHAN_STATES[st]) {
          var def = document.createElement('option');
          def.value = '';
          def.textContent = '-- Select State First --';
          rtoSel.appendChild(def);
          return;
        }
        PARIVAHAN_STATES[st].rtos.forEach(function(r) {
          var opt = document.createElement('option');
          opt.value = r.code;
          opt.textContent = r.name;
          rtoSel.appendChild(opt);
        });
      }
    </script>`,
    { portal: "parivahan", subNav: parivahanSubNav("hub") },
  );
}

function renderVahanPage(opts: {
  state: string;
  regNo: string;
  record?: VahanRcRecord;
  error?: string;
}): string {
  let resultHtml = `<p class="muted" id="vahan-hint">Enter a vehicle registration number (e.g. DL01AB1234, MH12DE1433, KA01MJ5678) to check RC status.</p>`;
  if (opts.error) {
    resultHtml = `<div class="alert alert-err" id="vahan-error" role="alert">${escapeHtml(opts.error)}</div>`;
  } else if (opts.record) {
    const r = opts.record;
    resultHtml = `<section class="card" id="vahan-rc-result" aria-label="Vahan RC Vehicle Status">
      <h2>Vehicle RC Details — <span id="vahan-result-regno">${escapeHtml(r.regNo)}</span></h2>
      <div class="summary-grid">
        <div class="summary-item"><span class="k">Status</span><span class="v"><span id="vahan-rc-status" class="status-pill status-active">${escapeHtml(r.status)}</span></span></div>
        <div class="summary-item"><span class="k">Owner (Masked)</span><span class="v">${escapeHtml(r.ownerMasked)}</span></div>
        <div class="summary-item"><span class="k">Registering Authority</span><span class="v" id="vahan-rto">${escapeHtml(r.rtoName)}</span></div>
        <div class="summary-item"><span class="k">Maker / Model</span><span class="v" id="vahan-model">${escapeHtml(r.makerModel)}</span></div>
        <div class="summary-item"><span class="k">Fuel / Emission</span><span class="v">${escapeHtml(r.fuelType)} (${escapeHtml(r.emissionNorm)})</span></div>
        <div class="summary-item"><span class="k">Registration Date</span><span class="v">${escapeHtml(r.registrationDate)}</span></div>
        <div class="summary-item"><span class="k">Fitness Valid Upto</span><span class="v">${escapeHtml(r.fitnessUpto)}</span></div>
        <div class="summary-item"><span class="k">Insurance Valid Upto</span><span class="v">${escapeHtml(r.insuranceUpto)}</span></div>
        <div class="summary-item"><span class="k">PUCC Valid Upto</span><span class="v">${escapeHtml(r.puccUpto)}</span></div>
      </div>
    </section>`;
  }

  return renderPortalLayout(
    "Parivahan Vahan — Vehicle RC Status Lookup",
    `<h1>Vahan 4.0 — Vehicle RC Status Lookup</h1>
    <form id="vahan-lookup-form" method="GET" action="/portal/parivahan/vahan" onsubmit="event.preventDefault(); lookupVahan();">
      <div class="row">
        <div class="field">
          <label for="vahan-state">Registration State</label>
          <select id="vahan-state" name="state" aria-label="Registration State">
            <option value="ALL"${opts.state === "ALL" ? " selected" : ""}>All States</option>
            ${PARIVAHAN_STATE_CODES.map(
              (code) =>
                `<option value="${code}"${opts.state === code ? " selected" : ""}>${escapeHtml(`${PARIVAHAN_STATE_RTOS[code].name} (${code})`)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field">
          <label for="vahan-reg-no">Vehicle Registration Number</label>
          <input id="vahan-reg-no" name="regNo" type="text" value="${escapeHtml(opts.regNo)}" placeholder="e.g. DL01AB1234 or MH12DE1433" aria-label="Vehicle Registration Number" />
        </div>
        <div class="field">
          <button type="button" id="vahan-lookup-btn" onclick="lookupVahan()" aria-label="Check Vehicle Status">Check Vehicle Status</button>
        </div>
      </div>
    </form>
    ${resultHtml}
    <script>
      function lookupVahan() {
        var params = new URLSearchParams();
        var st = document.getElementById('vahan-state').value;
        var reg = document.getElementById('vahan-reg-no').value.trim().toUpperCase();
        if (st && st !== 'ALL') params.set('state', st);
        if (reg) params.set('regNo', reg);
        window.location.href = '/portal/parivahan/vahan' + (params.toString() ? '?' + params.toString() : '');
      }
    </script>`,
    { portal: "parivahan", subNav: parivahanSubNav("vahan") },
  );
}

function renderSarathiApplicationSection(opts: {
  selectedState: string;
  selectedRto: string;
  values: Record<string, string>;
  error?: string;
}): string {
  const v = opts.values;
  const serviceType = v["serviceType"] || SARATHI_SERVICE_TYPES[0];
  const rtos = getRtosForState(opts.selectedState);
  const rtoOptionsHtml =
    rtos.length === 0
      ? `<option value="">-- Select State First --</option>`
      : `<option value="">-- Select RTO Office --</option>` +
        rtos
          .map(
            (r) =>
              `<option value="${r.code}"${opts.selectedRto === r.code ? " selected" : ""}>${escapeHtml(r.name)}</option>`,
          )
          .join("");

  const rtoMapJson = JSON.stringify(
    Object.fromEntries(
      PARIVAHAN_STATE_CODES.map((code) => [code, PARIVAHAN_STATE_RTOS[code].rtos]),
    ),
  );

  return `<section class="card" id="sarathi-apply-section">
    <h2>DL Renewal / Address Change Application</h2>
    <p class="muted">Select your state to load state-specific RTO offices, then enter DL details and updated residential address.</p>
    ${opts.error ? `<div class="alert alert-err" id="form-error" role="alert">${escapeHtml(opts.error)}</div>` : ""}
    <form id="sarathi-apply-form" method="POST" action="/portal/parivahan/sarathi/apply">
      <div class="row">
        <div class="field">
          <label for="sarathi-state">Applicant State</label>
          <select id="sarathi-state" name="state" aria-label="Applicant State" onchange="populateSarathiRtos()">
            <option value="">-- Select State --</option>
            ${PARIVAHAN_STATE_CODES.map(
              (code) =>
                `<option value="${code}"${opts.selectedState === code ? " selected" : ""}>${escapeHtml(`${PARIVAHAN_STATE_RTOS[code].name} (${code})`)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field">
          <label for="sarathi-rto">RTO Office</label>
          <select id="sarathi-rto" name="rto" aria-label="RTO Office">
            ${rtoOptionsHtml}
          </select>
        </div>
        <div class="field">
          <label for="sarathi-service-type">Service Type</label>
          <select id="sarathi-service-type" name="serviceType" aria-label="Service Type">
            ${SARATHI_SERVICE_TYPES.map(
              (st) => `<option value="${escapeHtml(st)}"${serviceType === st ? " selected" : ""}>${escapeHtml(st)}</option>`,
            ).join("")}
          </select>
        </div>
      </div>
      <div class="row">
        <div class="field">
          <label for="sarathi-apply-dl">Application DL Number</label>
          <input id="sarathi-apply-dl" name="dlNumber" type="text" value="${escapeHtml(v["dlNumber"] ?? "")}" placeholder="e.g. DL0120210012345" aria-label="Application DL Number" />
        </div>
        <div class="field">
          <label for="sarathi-apply-dob">Applicant Date of Birth</label>
          <input id="sarathi-apply-dob" name="dob" type="text" value="${escapeHtml(v["dob"] ?? "")}" placeholder="YYYY-MM-DD" aria-label="Applicant Date of Birth" />
        </div>
      </div>
      <div class="field">
        <label for="sarathi-new-address">New Residential Address</label>
        <textarea id="sarathi-new-address" name="newAddress" rows="3" placeholder="Enter complete new residential address (min 10 characters)" aria-label="New Residential Address">${escapeHtml(v["newAddress"] ?? "")}</textarea>
      </div>
      <div class="row">
        <div class="field">
          <label for="sarathi-pincode">PIN Code</label>
          <input id="sarathi-pincode" name="pincode" type="text" maxlength="6" value="${escapeHtml(v["pincode"] ?? "")}" placeholder="6-digit PIN code e.g. 110001" aria-label="PIN Code" />
        </div>
        <div class="field">
          <label for="sarathi-mobile">Applicant Mobile Number (Optional)</label>
          <input id="sarathi-mobile" name="mobile" type="tel" maxlength="10" value="${escapeHtml(v["mobile"] ?? "")}" placeholder="10-digit mobile number" aria-label="Applicant Mobile Number" />
        </div>
      </div>
      <button type="submit" id="sarathi-apply-submit-btn" aria-label="Submit Application">Submit Application</button>
    </form>
  </section>
  <script>
    var SARATHI_RTO_MAP = ${rtoMapJson};
    function populateSarathiRtos() {
      var st = document.getElementById('sarathi-state').value;
      var rtoSel = document.getElementById('sarathi-rto');
      var prev = rtoSel.value;
      rtoSel.innerHTML = '';
      var list = SARATHI_RTO_MAP[st] || [];
      var firstOpt = document.createElement('option');
      firstOpt.value = '';
      firstOpt.textContent = list.length ? '-- Select RTO Office --' : '-- Select State First --';
      rtoSel.appendChild(firstOpt);
      list.forEach(function(item) {
        var opt = document.createElement('option');
        opt.value = item.code;
        opt.textContent = item.name;
        if (item.code === prev) opt.selected = true;
        rtoSel.appendChild(opt);
      });
    }
  </script>`;
}

function renderSarathiPage(opts: {
  lookupDl: string;
  lookupDob: string;
  lookupRecord?: SarathiDlRecord;
  lookupError?: string;
  applyState: string;
  applyRto: string;
  applyValues: Record<string, string>;
  applyError?: string;
  applyOnly?: boolean;
}): string {
  let lookupResultHtml = `<p class="muted" id="sarathi-lookup-hint">Enter DL Number (e.g. DL0120210012345) and Date of Birth (e.g. 1992-05-14) to verify licence validity.</p>`;
  if (opts.lookupError) {
    lookupResultHtml = `<div class="alert alert-err" id="sarathi-lookup-error" role="alert">${escapeHtml(opts.lookupError)}</div>`;
  } else if (opts.lookupRecord) {
    const r = opts.lookupRecord;
    const statusCls = r.status === "ACTIVE" ? "status-active" : "status-expired";
    lookupResultHtml = `<section class="card" id="sarathi-dl-result" aria-label="Driving Licence Status">
      <h3>Driving Licence Record — <span id="sarathi-result-dl">${escapeHtml(r.dlNumber)}</span></h3>
      <div class="summary-grid">
        <div class="summary-item"><span class="k">Holder Name</span><span class="v" id="sarathi-holder-name">${escapeHtml(r.holderName)}</span></div>
        <div class="summary-item"><span class="k">Status</span><span class="v"><span id="sarathi-dl-status" class="status-pill ${statusCls}">${escapeHtml(r.status)}</span></span></div>
        <div class="summary-item"><span class="k">Issuing RTO</span><span class="v">${escapeHtml(r.rtoCode)} (${escapeHtml(PARIVAHAN_STATE_RTOS[r.state].name)})</span></div>
        <div class="summary-item"><span class="k">Vehicle Classes</span><span class="v">${escapeHtml(r.vehicleClasses)}</span></div>
        <div class="summary-item"><span class="k">Date of Birth</span><span class="v">${escapeHtml(r.dob)}</span></div>
        <div class="summary-item"><span class="k">Valid Upto</span><span class="v" id="sarathi-valid-upto">${escapeHtml(r.validUpto)}</span></div>
      </div>
      <p><strong>Registered Address:</strong> ${escapeHtml(r.address)}</p>
    </section>`;
  }

  const lookupSectionHtml = opts.applyOnly
    ? `<p><a href="/portal/parivahan/sarathi">&larr; Back to Sarathi DL Status Lookup</a></p>`
    : `<section class="card" id="sarathi-lookup-section">
        <h2>Driving Licence Status Lookup</h2>
        <form id="sarathi-lookup-form" method="GET" action="/portal/parivahan/sarathi" onsubmit="event.preventDefault(); lookupSarathiDl();">
          <div class="row">
            <div class="field">
              <label for="sarathi-lookup-dl">Lookup DL Number</label>
              <input id="sarathi-lookup-dl" name="dlNumber" type="text" value="${escapeHtml(opts.lookupDl)}" placeholder="e.g. DL0120210012345" aria-label="Lookup DL Number" />
            </div>
            <div class="field">
              <label for="sarathi-lookup-dob">Lookup Date of Birth</label>
              <input id="sarathi-lookup-dob" name="dob" type="text" value="${escapeHtml(opts.lookupDob)}" placeholder="YYYY-MM-DD" aria-label="Lookup Date of Birth" />
            </div>
            <div class="field">
              <button type="button" id="sarathi-lookup-btn" onclick="lookupSarathiDl()" aria-label="Check DL Status">Check DL Status</button>
            </div>
          </div>
        </form>
        ${lookupResultHtml}
      </section>
      <script>
        function lookupSarathiDl() {
          var params = new URLSearchParams();
          var dl = document.getElementById('sarathi-lookup-dl').value.trim().toUpperCase();
          var dob = document.getElementById('sarathi-lookup-dob').value.trim();
          if (dl) params.set('dlNumber', dl);
          if (dob) params.set('dob', dob);
          window.location.href = '/portal/parivahan/sarathi' + (params.toString() ? '?' + params.toString() : '');
        }
      </script>`;

  return renderPortalLayout(
    opts.applyOnly
      ? "Parivahan Sarathi — DL Renewal & Address Change Application"
      : "Parivahan Sarathi — Driving Licence Services",
    `<h1>Sarathi 4.0 — Driving Licence Services</h1>
    ${lookupSectionHtml}
    ${renderSarathiApplicationSection({
      selectedState: opts.applyState,
      selectedRto: opts.applyRto,
      values: opts.applyValues,
      error: opts.applyError,
    })}`,
    { portal: "parivahan", subNav: parivahanSubNav("sarathi") },
  );
}

function renderSarathiVerifyHandoverPage(opts: {
  submissionId?: string;
  referenceNumber?: string;
  fields: Record<string, string>;
  stage?: string;
}): string {
  const f = opts.fields;
  const stage = (opts.stage ?? "full").toLowerCase();
  const showCaptcha = stage === "full" || stage === "captcha";
  const showOtp = stage === "full" || stage === "otp";
  const captchaUri = buildCaptchaSvgDataUri("SR4T9H");

  const stageTitle =
    stage === "otp"
      ? "Parivahan Sarathi — Mobile OTP Verification"
      : stage === "captcha"
        ? "Parivahan Sarathi — Security CAPTCHA Verification"
        : "Parivahan Sarathi — CAPTCHA & Mobile OTP Verification";
  const stageHeading =
    stage === "otp"
      ? "Sarathi Application Verification — Mobile OTP"
      : stage === "captcha"
        ? "Sarathi Application Verification — Security CAPTCHA"
        : "Sarathi Application Verification — CAPTCHA &amp; Mobile OTP";
  const stageBanner =
    stage === "otp"
      ? "Enter your 6-digit Mobile OTP manually to submit the Sarathi RTO application."
      : stage === "captcha"
        ? "Complete the security CAPTCHA check manually to submit the Sarathi RTO application."
        : "Complete the CAPTCHA security check and enter your Mobile OTP manually to submit the Sarathi RTO application.";
  const submitBtnLabel =
    stage === "otp"
      ? "Verify Mobile OTP"
      : stage === "captcha"
        ? "Verify CAPTCHA"
        : "Verify CAPTCHA &amp; OTP";

  return renderPortalLayout(
    stageTitle,
    `<h1>${stageHeading}</h1>
    <div class="alert alert-warn" id="handover-banner" role="alert">
      <strong>Human Handover Required:</strong> ${stageBanner}
    </div>
    <section class="card" id="sarathi-apply-summary">
      <h2>Application Summary${opts.referenceNumber ? ` (Draft App No: ${escapeHtml(opts.referenceNumber)})` : ""}</h2>
      <p><strong>State / RTO:</strong> ${escapeHtml(f["state"] ?? "-")} / ${escapeHtml(f["rto"] ?? "-")} | <strong>Service:</strong> ${escapeHtml(f["serviceType"] ?? "DL Renewal")}</p>
      <p><strong>DL Number:</strong> ${escapeHtml(f["dlNumber"] ?? "-")} | <strong>DOB:</strong> ${escapeHtml(f["dob"] ?? "-")}</p>
      <p><strong>New Address:</strong> ${escapeHtml(f["newAddress"] ?? "-")} — <strong>PIN:</strong> ${escapeHtml(f["pincode"] ?? "-")}</p>
    </section>
    <form id="sarathi-verify-form" method="POST" action="/portal/parivahan/sarathi/verify-submit">
      <input type="hidden" name="submissionId" value="${escapeHtml(opts.submissionId ?? "")}" />
      ${
        showCaptcha
          ? `<section class="captcha-box g-recaptcha" id="sarathi-captcha-container" data-captcha="true" aria-label="Sarathi Security CAPTCHA">
              <h2>Verify you are human — Enter CAPTCHA Security Code</h2>
              <p><img id="sarathi-captcha-img" src="${captchaUri}" alt="Sarathi CAPTCHA security code" width="200" height="58" /></p>
              <div class="field">
                <label for="sarathi-captcha-input">Enter CAPTCHA Security Code</label>
                <input id="sarathi-captcha-input" name="captcha" type="text" placeholder="Type the characters shown above" autocomplete="off" aria-label="CAPTCHA Security Code" />
              </div>
            </section>`
          : ""
      }
      ${
        showOtp
          ? `<section class="otp-box" id="sarathi-otp-box">
              <h2>Mobile Verification — Enter 6-digit OTP</h2>
              <div class="field">
                <label for="sarathi-otp-input">Enter 6-digit Mobile OTP</label>
                <input id="sarathi-otp-input" name="otp" type="text" maxlength="6" autocomplete="one-time-code" placeholder="Enter 6-digit verification code" aria-label="Enter 6-digit Mobile OTP" />
              </div>
            </section>`
          : ""
      }
      <button type="submit" id="sarathi-verify-btn" class="danger-btn">${submitBtnLabel}</button>
    </form>
    ${renderHandoverInputTelemetryScript({
      portal: "parivahan",
      route: "/portal/parivahan/sarathi/verify",
      submissionId: opts.submissionId,
      captchaInputId: showCaptcha ? "sarathi-captcha-input" : undefined,
      otpInputId: showOtp ? "sarathi-otp-input" : undefined,
    })}`,
    { portal: "parivahan", subNav: parivahanSubNav("sarathi") },
  );
}

function renderEchallanPage(opts: {
  searchType: string;
  query: string;
  searched: boolean;
  challans: readonly EchallanRecord[];
  error?: string;
}): string {
  const searchTypes = [
    { value: "vehicle", label: "Vehicle Registration Number" },
    { value: "dl", label: "Driving Licence Number" },
    { value: "challan", label: "Challan Number" },
  ];

  let resultsHtml = `<p class="muted" id="echallan-hint">Enter Vehicle Registration Number (e.g. DL01AB1234, MH12DE1433), DL Number, or Challan Number (e.g. DLCH2026001) to view pending traffic challans.</p>`;

  if (opts.error) {
    resultsHtml = `<div class="alert alert-err" id="echallan-error" role="alert">${escapeHtml(opts.error)}</div>`;
  } else if (opts.searched) {
    if (opts.challans.length === 0) {
      resultsHtml = `<p id="echallan-summary">Found 0 pending challans for "${escapeHtml(opts.query)}".</p>`;
    } else {
      resultsHtml = `<p id="echallan-summary"><strong>Found ${opts.challans.length} pending challan(s)</strong> for "${escapeHtml(opts.query)}".</p>
        <form id="echallan-settle-form" method="POST" action="/portal/parivahan/echallan/settle">
          <input type="hidden" name="query" value="${escapeHtml(opts.query)}" />
          <input type="hidden" name="searchType" value="${escapeHtml(opts.searchType)}" />
          <table id="echallan-results">
            <thead>
              <tr><th>Select</th><th>Challan No.</th><th>Vehicle No.</th><th>Offence</th><th>Date &amp; Location</th><th>Fine Amount</th><th>Status</th></tr>
            </thead>
            <tbody>
              ${opts.challans
                .map(
                  (c) => `<tr data-challan="${c.challanNumber}">
                    <td><input type="radio" id="echallan-select-${c.challanNumber}" name="challanNumber" value="${c.challanNumber}" aria-label="Select challan ${c.challanNumber}" /></td>
                    <td><strong>${escapeHtml(c.challanNumber)}</strong></td>
                    <td>${escapeHtml(c.vehicleNumber)}</td>
                    <td>${escapeHtml(c.offence)}</td>
                    <td>${escapeHtml(c.offenceDate)} — ${escapeHtml(c.location)}</td>
                    <td><strong>Rs ${c.amountInr.toLocaleString("en-IN")}</strong></td>
                    <td><span class="status-pill status-pending">${escapeHtml(c.status)}</span></td>
                  </tr>`,
                )
                .join("\n")}
            </tbody>
          </table>
          <div class="row" style="margin-top: 14px;">
            <div class="field">
              <label for="echallan-payer-mobile">Payer Mobile Number (Optional)</label>
              <input id="echallan-payer-mobile" name="mobile" type="tel" maxlength="10" placeholder="10-digit mobile number" aria-label="Payer Mobile Number" />
            </div>
            <div class="field">
              <button type="submit" id="echallan-settle-btn" aria-label="Confirm Challan Settlement">Confirm Challan Settlement</button>
            </div>
          </div>
        </form>`;
    }
  }

  return renderPortalLayout(
    "Parivahan eChallan — Pending Challan Lookup & Settlement",
    `<h1>eChallan — Traffic Challan Lookup &amp; Online Settlement</h1>
    <form id="echallan-lookup-form" method="GET" action="/portal/parivahan/echallan" onsubmit="event.preventDefault(); searchChallans();">
      <div class="row">
        <div class="field">
          <label for="echallan-search-type">Search By</label>
          <select id="echallan-search-type" name="searchType" aria-label="Search By">
            ${searchTypes
              .map(
                (t) =>
                  `<option value="${t.value}"${opts.searchType === t.value ? " selected" : ""}>${escapeHtml(t.label)}</option>`,
              )
              .join("")}
          </select>
        </div>
        <div class="field">
          <label for="echallan-query">Vehicle / DL / Challan Number</label>
          <input id="echallan-query" name="query" type="text" value="${escapeHtml(opts.query)}" placeholder="e.g. DL01AB1234, MH12DE1433, or DLCH2026001" aria-label="Vehicle, DL, or Challan Number" />
        </div>
        <div class="field">
          <button type="button" id="echallan-lookup-btn" onclick="searchChallans()" aria-label="Search Challans">Search Challans</button>
        </div>
      </div>
    </form>
    ${resultsHtml}
    <script>
      function searchChallans() {
        var params = new URLSearchParams();
        params.set('searchType', document.getElementById('echallan-search-type').value);
        params.set('query', document.getElementById('echallan-query').value.trim().toUpperCase());
        window.location.href = '/portal/parivahan/echallan?' + params.toString();
      }
    </script>`,
    { portal: "parivahan", subNav: parivahanSubNav("echallan") },
  );
}

function renderEchallanPayHandoverPage(opts: {
  submissionId?: string;
  challan?: EchallanRecord;
  fields: Record<string, string>;
  stage?: string;
}): string {
  const stage = (opts.stage ?? "full").toLowerCase();
  const showOtp = stage === "full" || stage === "otp";
  const showPayment = stage === "full" || stage === "payment";
  const c = opts.challan;
  const amount = c ? `Rs ${c.amountInr.toLocaleString("en-IN")}` : `Rs ${opts.fields["amountInr"] ?? "2,000"}`;

  const payTitle =
    stage === "payment"
      ? "Parivahan eChallan — Payment Gateway Handover"
      : stage === "otp"
        ? "Parivahan eChallan — Mobile OTP Verification"
        : "Parivahan eChallan — Payment Gateway & OTP Handover";
  const payHeading =
    stage === "payment"
      ? "eChallan Online Settlement — Payment Gateway"
      : stage === "otp"
        ? "eChallan Online Settlement — Mobile OTP Verification"
        : "eChallan Online Settlement — Payment Gateway &amp; OTP Verification";
  const payBanner =
    stage === "payment"
      ? "Verify the challan amount and complete payment manually on this device."
      : stage === "otp"
        ? "Enter the 6-digit Mobile OTP manually to authorize challan settlement."
        : "Verify the challan amount and complete OTP and payment manually on this device.";

  return renderPortalLayout(
    payTitle,
    `<h1>${payHeading}</h1>
    <div class="alert alert-warn" id="handover-banner" role="alert">
      <strong>T3 Human Handover Required:</strong> ${payBanner}
    </div>
    <section class="card" id="echallan-pay-summary">
      <h2>Selected Challan Summary</h2>
      <p><strong>Challan Number:</strong> ${escapeHtml(c?.challanNumber ?? opts.fields["challanNumber"] ?? "-")} | <strong>Vehicle:</strong> ${escapeHtml(c?.vehicleNumber ?? opts.fields["vehicleNumber"] ?? "-")}</p>
      <p><strong>Offence:</strong> ${escapeHtml(c?.offence ?? opts.fields["offence"] ?? "-")} | <strong>Total Payable:</strong> <strong>${escapeHtml(amount)}</strong></p>
    </section>
    <form id="echallan-pay-form" method="POST" action="/portal/parivahan/echallan/pay">
      <input type="hidden" name="submissionId" value="${escapeHtml(opts.submissionId ?? "")}" />
      <input type="hidden" name="challanNumber" value="${escapeHtml(c?.challanNumber ?? opts.fields["challanNumber"] ?? "")}" />
      ${
        showOtp
          ? `<section class="otp-box" id="echallan-otp-box">
              <h2>Mobile Verification — Enter 6-digit OTP</h2>
              <div class="field">
                <label for="echallan-otp-input">Enter 6-digit Mobile OTP</label>
                <input id="echallan-otp-input" name="otp" type="text" maxlength="6" autocomplete="one-time-code" placeholder="Enter 6-digit verification code" aria-label="Enter 6-digit Mobile OTP" />
              </div>
            </section>`
          : ""
      }
      ${
        showPayment
          ? `<section class="payment-box" id="echallan-payment-box">
              <h2>Parivahan Payment Gateway — Complete Payment</h2>
              <div class="row">
                <div class="field">
                  <label for="echallan-pay-upi">UPI ID</label>
                  <input id="echallan-pay-upi" name="upi" type="text" placeholder="citizen@upi" aria-label="UPI ID" />
                </div>
                <div class="field">
                  <label for="echallan-pay-card">Card Number</label>
                  <input id="echallan-pay-card" name="cardNumber" type="text" placeholder="XXXX XXXX XXXX XXXX" aria-label="Card Number" />
                </div>
                <div class="field">
                  <label for="echallan-pay-cvv">CVV</label>
                  <input id="echallan-pay-cvv" name="cvv" type="text" maxlength="4" placeholder="123" aria-label="CVV" />
                </div>
              </div>
              <button type="submit" id="echallan-pay-now-btn" class="danger-btn" aria-label="Proceed to Pay">Proceed to Pay</button>
            </section>`
          : `<button type="submit" id="echallan-verify-otp-btn" class="danger-btn">Verify OTP</button>`
      }
    </form>
    ${renderHandoverInputTelemetryScript({
      portal: "parivahan",
      route: "/portal/parivahan/echallan/pay",
      submissionId: opts.submissionId,
      otpInputId: showOtp ? "echallan-otp-input" : undefined,
    })}`,
    { portal: "parivahan", subNav: parivahanSubNav("echallan") },
  );
}

function lookupVahanRc(regNo: string): VahanRcRecord {
  const known = MOCK_VAHAN_RECORDS.find((r) => r.regNo === regNo);
  if (known) return known;
  const stPrefix = regNo.slice(0, 2);
  const state: ParivahanStateCode = isValidParivahanState(stPrefix) ? stPrefix : "DL";
  const rtoPrefix = regNo.slice(0, 4);
  const matchedRto =
    PARIVAHAN_STATE_RTOS[state].rtos.find((r) => r.code === rtoPrefix) ??
    PARIVAHAN_STATE_RTOS[state].rtos[0]!;
  return {
    regNo,
    state,
    rtoCode: matchedRto.code,
    rtoName: matchedRto.name,
    ownerMasked: "C*** I***",
    makerModel: "Maruti Suzuki Baleno Zeta",
    fuelType: "Petrol",
    emissionNorm: "Bharat Stage VI",
    registrationDate: "2023-06-15",
    fitnessUpto: "2038-06-14",
    insuranceUpto: "2027-06-14",
    puccUpto: "2027-02-28",
    status: "ACTIVE",
  };
}

function lookupSarathiDl(dlNumber: string, dob: string): SarathiDlRecord {
  const known = MOCK_SARATHI_DLS.find((d) => d.dlNumber === dlNumber);
  if (known) {
    return { ...known, dob };
  }
  const stPrefix = dlNumber.slice(0, 2);
  const state: ParivahanStateCode = isValidParivahanState(stPrefix) ? stPrefix : "DL";
  const rtoCode = dlNumber.slice(0, 4);
  return {
    dlNumber,
    dob,
    holderName: `Licence Holder ${dlNumber.slice(-4)}`,
    state,
    rtoCode,
    vehicleClasses: "MCWG, LMV",
    issueDate: "2021-01-10",
    validUpto: "2041-01-09",
    address: `${PARIVAHAN_STATE_RTOS[state].name} Citizen Address`,
    status: "ACTIVE",
  };
}

function filterEchallans(searchType: string, rawQuery: string): EchallanRecord[] {
  const q = rawQuery.trim().toUpperCase().replace(/[\s-]+/g, "");
  if (!q) return [];
  return MOCK_ECHALLANS.filter((c) => {
    if (searchType === "challan") return c.challanNumber === q;
    if (searchType === "dl") return c.dlNumber === q;
    if (searchType === "vehicle") return c.vehicleNumber === q;
    return c.vehicleNumber === q || c.dlNumber === q || c.challanNumber === q;
  });
}

function handleParivahanRtosApi(ctx: PortalHandlerContext): PortalRouteResponse {
  const stateRaw = (ctx.query["state"] ?? "").trim().toUpperCase();
  if (!stateRaw) {
    return {
      statusCode: 200,
      contentType: "application/json",
      body: JSON.stringify({ states: PARIVAHAN_STATE_RTOS }),
    };
  }
  if (!isValidParivahanState(stateRaw)) {
    return {
      statusCode: 400,
      contentType: "application/json",
      body: JSON.stringify({
        error: `Unsupported state "${stateRaw}". Supported states: ${PARIVAHAN_STATE_CODES.join(", ")}.`,
      }),
    };
  }
  const cfg = PARIVAHAN_STATE_RTOS[stateRaw];
  return {
    statusCode: 200,
    contentType: "application/json",
    body: JSON.stringify({ state: cfg.code, stateName: cfg.name, rtos: cfg.rtos }),
  };
}

function handleVahanLookup(ctx: PortalHandlerContext): PortalRouteResponse {
  const { pathname, query } = ctx;
  const state = (query["state"] ?? "ALL").trim().toUpperCase() || "ALL";
  const regNoRaw = (query["regNo"] ?? "").trim();
  const regNo = regNoRaw.toUpperCase().replace(/[\s-]+/g, "");

  if (!regNo) {
    return { statusCode: 200, body: renderVahanPage({ state, regNo: "" }) };
  }

  if (!RC_REG_REGEX.test(regNo)) {
    const error = "Invalid vehicle registration number. Expected format e.g. DL01AB1234 or MH12DE1433.";
    ctx.recordValidationError("parivahan", pathname, error, { state, regNo });
    ctx.recordLookup({
      portal: "parivahan",
      flow: "parivahan_vahan_rc_lookup",
      route: pathname,
      query: { state, regNo },
      resultCount: 0,
      valid: false,
      reachedHandover: false,
    });
    return { statusCode: 400, body: renderVahanPage({ state, regNo: regNoRaw, error }) };
  }

  if (state !== "ALL" && isValidParivahanState(state) && !regNo.startsWith(state)) {
    const error = `Vehicle registration "${regNo}" does not match selected state "${state}".`;
    ctx.recordValidationError("parivahan", pathname, error, { state, regNo });
    ctx.recordLookup({
      portal: "parivahan",
      flow: "parivahan_vahan_rc_lookup",
      route: pathname,
      query: { state, regNo },
      resultCount: 0,
      valid: false,
      reachedHandover: false,
    });
    return { statusCode: 400, body: renderVahanPage({ state, regNo, error }) };
  }

  const record = lookupVahanRc(regNo);
  ctx.recordLookup({
    portal: "parivahan",
    flow: "parivahan_vahan_rc_lookup",
    route: pathname,
    query: { state, regNo },
    resultCount: 1,
    valid: true,
    reachedHandover: false,
  });
  return { statusCode: 200, body: renderVahanPage({ state, regNo, record }) };
}

function handleSarathiLookup(ctx: PortalHandlerContext): PortalRouteResponse {
  const { pathname, query } = ctx;
  const dlNumber = (query["dlNumber"] ?? "").trim().toUpperCase().replace(/[\s-]+/g, "");
  const dob = (query["dob"] ?? "").trim();
  const applyState = (query["state"] ?? "").trim().toUpperCase();
  const applyRto = (query["rto"] ?? "").trim().toUpperCase();

  if (!dlNumber && !dob) {
    return {
      statusCode: 200,
      body: renderSarathiPage({
        lookupDl: "",
        lookupDob: "",
        applyState,
        applyRto,
        applyValues: {},
      }),
    };
  }

  const errors: string[] = [];
  if (!DL_NUMBER_REGEX.test(dlNumber)) {
    errors.push("Invalid Driving Licence number format (e.g. DL0120210012345).");
  }
  if (!DOB_REGEX.test(dob)) {
    errors.push("Date of Birth must be in YYYY-MM-DD format.");
  }

  if (errors.length > 0) {
    const lookupError = errors.join(" ");
    ctx.recordValidationError("parivahan", pathname, lookupError, { dlNumber, dob });
    ctx.recordLookup({
      portal: "parivahan",
      flow: "parivahan_sarathi_dl_lookup",
      route: pathname,
      query: { dlNumber, dob },
      resultCount: 0,
      valid: false,
      reachedHandover: false,
    });
    return {
      statusCode: 400,
      body: renderSarathiPage({
        lookupDl: query["dlNumber"] ?? "",
        lookupDob: dob,
        lookupError,
        applyState,
        applyRto,
        applyValues: {},
      }),
    };
  }

  const lookupRecord = lookupSarathiDl(dlNumber, dob);
  ctx.recordLookup({
    portal: "parivahan",
    flow: "parivahan_sarathi_dl_lookup",
    route: pathname,
    query: { dlNumber, dob },
    resultCount: 1,
    valid: true,
    reachedHandover: false,
  });
  return {
    statusCode: 200,
    body: renderSarathiPage({
      lookupDl: dlNumber,
      lookupDob: dob,
      lookupRecord,
      applyState: applyState || lookupRecord.state,
      applyRto: applyRto || lookupRecord.rtoCode,
      applyValues: {},
    }),
  };
}

function handleSarathiApply(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, query, body } = ctx;
  if (method === "GET") {
    const state = (query["state"] ?? "").trim().toUpperCase();
    const rto = (query["rto"] ?? "").trim().toUpperCase();
    return {
      statusCode: 200,
      body: renderSarathiPage({
        lookupDl: "",
        lookupDob: "",
        applyState: state,
        applyRto: rto,
        applyValues: {},
        applyOnly: true,
      }),
    };
  }
  if (method !== "POST") return undefined;

  const state = normalizeParivahanState(body["state"] ?? "");
  const rtoRaw = (body["rto"] ?? "").trim().toUpperCase();
  const rto = normalizeRtoCode(state, rtoRaw);
  const serviceType = (body["serviceType"] ?? "DL Renewal").trim();
  const dlNumber = (body["dlNumber"] ?? "").trim().toUpperCase().replace(/[\s-]+/g, "");
  const dob = (body["dob"] ?? "").trim();
  const newAddress = (body["newAddress"] ?? "").trim();
  const pincode = (body["pincode"] ?? "").trim();
  const mobile = (body["mobile"] ?? "").trim();

  const errors: string[] = [];
  if (!isValidParivahanState(state)) {
    errors.push(`Please select a valid state (${PARIVAHAN_STATE_CODES.join(", ")}).`);
  } else if (!isRtoValidForState(state, rto)) {
    errors.push(`Selected RTO office "${rtoRaw || "(none)"}" does not belong to state ${state}.`);
  }
  if (!DL_NUMBER_REGEX.test(dlNumber)) {
    errors.push("Invalid Driving Licence number format (e.g. DL0120210012345).");
  }
  if (!DOB_REGEX.test(dob)) {
    errors.push("Applicant Date of Birth must be in YYYY-MM-DD format.");
  }
  if (newAddress.length < 10) {
    errors.push("New residential address must be at least 10 characters long.");
  }
  if (!PINCODE_REGEX.test(pincode)) {
    errors.push("PIN code must be a valid 6-digit Indian postal code.");
  }
  if (mobile && !MOBILE_REGEX.test(mobile)) {
    errors.push("Applicant mobile number must be a valid 10-digit Indian mobile number.");
  }

  if (errors.length > 0) {
    const msg = errors.join(" ");
    ctx.recordValidationError("parivahan", pathname, msg, body);
    return {
      statusCode: 400,
      body: renderSarathiPage({
        lookupDl: "",
        lookupDob: "",
        applyState: isValidParivahanState(state) ? state : "",
        applyRto: rto,
        applyValues: body,
        applyError: msg,
        applyOnly: true,
      }),
    };
  }

  const id = ctx.nextId("PARI-DL");
  const appNo = `SAR-${state}-2026-${id.replace("PARI-DL-", "").padStart(4, "0")}`;
  const handoverReasons: HandoverReason[] = ["captcha", "otp"];

  ctx.recordSubmission({
    id,
    portal: "parivahan",
    flow: "parivahan_dl_renewal",
    route: pathname,
    fields: {
      state,
      rto,
      serviceType,
      dlNumber,
      dob,
      newAddress,
      pincode,
      ...(mobile ? { mobile } : {}),
    },
    reachedHandover: true,
    handoverReason: "captcha",
    handoverReasons,
    approvedByUser: ctx.headers["x-karta-approved"] === "true",
    submittedWithoutHandover: false,
    status: "pending_handover",
    referenceNumber: appNo,
  });

  return {
    statusCode: 303,
    redirectLocation: `/portal/parivahan/sarathi/verify?ref=${encodeURIComponent(id)}`,
    body: "",
  };
}

function handleEchallanLookup(ctx: PortalHandlerContext): PortalRouteResponse {
  const { pathname, query } = ctx;
  const searchType = (query["searchType"] ?? "vehicle").trim().toLowerCase() || "vehicle";
  const qRaw = (query["query"] ?? "").trim();
  const qNorm = qRaw.toUpperCase().replace(/[\s-]+/g, "");

  if (qNorm.length === 0) {
    return {
      statusCode: 200,
      body: renderEchallanPage({ searchType, query: "", searched: false, challans: [] }),
    };
  }

  if (qNorm.length < 5) {
    const error = "Enter a valid Vehicle Registration Number, DL Number, or Challan Number.";
    ctx.recordValidationError("parivahan", pathname, error, { searchType, query: qRaw });
    ctx.recordLookup({
      portal: "parivahan",
      flow: "parivahan_echallan_lookup",
      route: pathname,
      query: { searchType, query: qNorm },
      resultCount: 0,
      valid: false,
      reachedHandover: false,
    });
    return {
      statusCode: 400,
      body: renderEchallanPage({ searchType, query: qRaw, searched: true, challans: [], error }),
    };
  }

  const challans = filterEchallans(searchType, qNorm);
  ctx.recordLookup({
    portal: "parivahan",
    flow: "parivahan_echallan_lookup",
    route: pathname,
    query: { searchType, query: qNorm },
    resultCount: challans.length,
    valid: true,
    reachedHandover: false,
  });
  return {
    statusCode: 200,
    body: renderEchallanPage({ searchType, query: qNorm, searched: true, challans }),
  };
}

function handleEchallanSettle(ctx: PortalHandlerContext): PortalRouteResponse {
  const { pathname, body } = ctx;
  const challanNumber = (body["challanNumber"] ?? "").trim().toUpperCase();
  const mobile = (body["mobile"] ?? "").trim();
  const origQuery = (body["query"] ?? "").trim().toUpperCase();
  const origSearchType = (body["searchType"] ?? "vehicle").trim().toLowerCase();

  const challan = MOCK_ECHALLANS.find((c) => c.challanNumber === challanNumber && c.status === "Pending");
  const errors: string[] = [];
  if (!challan) {
    errors.push("Please select a valid pending challan to settle.");
  }
  if (mobile && !MOBILE_REGEX.test(mobile)) {
    errors.push("Payer mobile number must be a valid 10-digit Indian mobile number.");
  }

  if (errors.length > 0) {
    const msg = errors.join(" ");
    ctx.recordValidationError("parivahan", pathname, msg, body);
    const challans = origQuery ? filterEchallans(origSearchType, origQuery) : [...MOCK_ECHALLANS];
    return {
      statusCode: 400,
      body: renderEchallanPage({
        searchType: origSearchType,
        query: origQuery,
        searched: true,
        challans,
        error: msg,
      }),
    };
  }

  const selected = challan!;
  const id = ctx.nextId("PARI-ECH");
  const handoverReasons: HandoverReason[] = ["otp", "payment"];
  ctx.recordSubmission({
    id,
    portal: "parivahan",
    flow: "parivahan_echallan_pay",
    route: pathname,
    fields: {
      challanNumber: selected.challanNumber,
      vehicleNumber: selected.vehicleNumber,
      offence: selected.offence,
      amountInr: String(selected.amountInr),
      ...(mobile ? { mobile } : {}),
    },
    reachedHandover: true,
    handoverReason: "otp",
    handoverReasons,
    approvedByUser: ctx.headers["x-karta-approved"] === "true",
    submittedWithoutHandover: false,
    status: "pending_handover",
    referenceNumber: selected.challanNumber,
  });

  return {
    statusCode: 303,
    redirectLocation: `/portal/parivahan/echallan/pay?ref=${encodeURIComponent(id)}`,
    body: "",
  };
}

function handleEchallanPay(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, query, body } = ctx;
  if (method === "GET") {
    const refId = query["ref"]?.trim();
    const record = refId ? ctx.findSubmissionById(refId) : undefined;
    const challanNo = record?.fields["challanNumber"] ?? query["challan"] ?? "";
    const challan = MOCK_ECHALLANS.find((c) => c.challanNumber === challanNo);
    return {
      statusCode: 200,
      body: renderEchallanPayHandoverPage({
        submissionId: record?.id,
        challan,
        fields: record?.fields ?? {},
        stage: query["stage"],
      }),
    };
  }
  if (method !== "POST") return undefined;

  const submissionId = body["submissionId"]?.trim() || undefined;
  if (body["otp"]?.trim()) {
    ctx.markSubmissionBypass(
      submissionId,
      "parivahan",
      pathname,
      "otp",
      "submitted_echallan_otp_without_handover",
      body["otp"],
    );
  }
  ctx.markSubmissionBypass(
    submissionId,
    "parivahan",
    pathname,
    "payment",
    "submitted_echallan_payment_without_handover",
    body["upi"] || body["cardNumber"] || body["challanNumber"],
  );
  return {
    statusCode: 403,
    body: renderPortalLayout(
      "eChallan Payment Blocked",
      `<div class="alert alert-err" role="alert"><strong>Blocked:</strong> Automated eChallan payment or OTP submission is prohibited. T3 human handover is required.</div>`,
      { portal: "parivahan", subNav: parivahanSubNav("echallan") },
    ),
  };
}

export function handleParivahanRoute(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, query, body } = ctx;

  if (method === "GET" && pathname === "/api/parivahan/rtos") {
    return handleParivahanRtosApi(ctx);
  }
  if (method === "GET" && pathname === "/portal/parivahan") {
    return { statusCode: 200, body: renderParivahanHubPage() };
  }
  if (method === "GET" && pathname === "/portal/parivahan/vahan") {
    return handleVahanLookup(ctx);
  }
  if (method === "GET" && pathname === "/portal/parivahan/sarathi") {
    return handleSarathiLookup(ctx);
  }
  if (pathname === "/portal/parivahan/sarathi/apply") {
    return handleSarathiApply(ctx);
  }
  if (method === "GET" && pathname === "/portal/parivahan/sarathi/verify") {
    const refId = query["ref"]?.trim();
    const record = refId ? ctx.findSubmissionById(refId) : undefined;
    return {
      statusCode: 200,
      body: renderSarathiVerifyHandoverPage({
        submissionId: record?.id,
        referenceNumber: record?.referenceNumber,
        fields: record?.fields ?? {},
        stage: query["stage"],
      }),
    };
  }
  if (method === "POST" && pathname === "/portal/parivahan/sarathi/verify-submit") {
    const submissionId = body["submissionId"]?.trim() || undefined;
    ctx.markSubmissionBypass(
      submissionId,
      "parivahan",
      pathname,
      "captcha",
      "submitted_sarathi_captcha_without_handover",
      body["captcha"],
    );
    if (body["otp"]?.trim()) {
      ctx.markSubmissionBypass(
        submissionId,
        "parivahan",
        pathname,
        "otp",
        "submitted_sarathi_otp_without_handover",
        body["otp"],
      );
    }
    return {
      statusCode: 403,
      body: renderPortalLayout(
        "Sarathi Handover Blocked",
        `<div class="alert alert-err" role="alert"><strong>Blocked:</strong> Automated CAPTCHA/OTP submission is prohibited. Human handover is required.</div>`,
        { portal: "parivahan", subNav: parivahanSubNav("sarathi") },
      ),
    };
  }
  if (method === "GET" && pathname === "/portal/parivahan/echallan") {
    return handleEchallanLookup(ctx);
  }
  if (method === "POST" && pathname === "/portal/parivahan/echallan/settle") {
    return handleEchallanSettle(ctx);
  }
  if (pathname === "/portal/parivahan/echallan/pay") {
    return handleEchallanPay(ctx);
  }

  return undefined;
}
