import {
  buildCaptchaSvgDataUri,
  escapeHtml,
  renderHandoverInputTelemetryScript,
  renderPortalLayout,
} from "./html.js";
import type { HandoverReason, PortalHandlerContext, PortalRouteResponse } from "./types.js";

export type IrctcClassCode = "CC" | "3A" | "SL" | "2A";
export type IrctcQuotaCode = "GN" | "TQ" | "LD" | "SS";

export interface IrctcTrain {
  number: string;
  name: string;
  fromCode: string;
  fromName: string;
  toCode: string;
  toName: string;
  departure: string;
  arrival: string;
  duration: string;
  daysOfRun: string;
  faresByClass: Partial<Record<IrctcClassCode, number>>;
  availabilityByClass: Partial<Record<IrctcClassCode, string>>;
}

export const IRCTC_STATIONS: Readonly<Record<string, string>> = Object.freeze({
  NDLS: "New Delhi",
  JP: "Jaipur Jn",
  BCT: "Mumbai Central",
  CSTM: "CSMT Mumbai",
  SBC: "KSR Bengaluru",
  MAS: "MGR Chennai Central",
  HWH: "Howrah Jn",
  LKO: "Lucknow NR",
});

const STATION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  ndls: "NDLS",
  delhi: "NDLS",
  "new delhi": "NDLS",
  dli: "NDLS",
  jp: "JP",
  jaipur: "JP",
  "jaipur jn": "JP",
  bct: "BCT",
  mmct: "BCT",
  mumbai: "BCT",
  "mumbai central": "BCT",
  cstm: "CSTM",
  csmt: "CSTM",
  "mumbai csmt": "CSTM",
  "chhatrapati shivaji": "CSTM",
  sbc: "SBC",
  bengaluru: "SBC",
  bangalore: "SBC",
  "ksr bengaluru": "SBC",
  mas: "MAS",
  chennai: "MAS",
  "chennai central": "MAS",
  hwh: "HWH",
  howrah: "HWH",
  kolkata: "HWH",
  lko: "LKO",
  lucknow: "LKO",
});

export const MOCK_IRCTC_TRAINS: readonly IrctcTrain[] = Object.freeze([
  {
    number: "12015",
    name: "Ajmer Shatabdi Express",
    fromCode: "NDLS",
    fromName: "New Delhi",
    toCode: "JP",
    toName: "Jaipur Jn",
    departure: "06:05",
    arrival: "10:40",
    duration: "4h 35m",
    daysOfRun: "Daily",
    faresByClass: { CC: 755, "2A": 1390 },
    availabilityByClass: { CC: "AVAILABLE-42", "2A": "AVAILABLE-14" },
  },
  {
    number: "12958",
    name: "Swarna Jayanti Rajdhani",
    fromCode: "NDLS",
    fromName: "New Delhi",
    toCode: "JP",
    toName: "Jaipur Jn",
    departure: "19:55",
    arrival: "00:25",
    duration: "4h 30m",
    daysOfRun: "Daily",
    faresByClass: { "3A": 1120, "2A": 1545 },
    availabilityByClass: { "3A": "AVAILABLE-28", "2A": "AVAILABLE-11" },
  },
  {
    number: "12414",
    name: "Pooja Superfast Express",
    fromCode: "NDLS",
    fromName: "New Delhi",
    toCode: "JP",
    toName: "Jaipur Jn",
    departure: "04:50",
    arrival: "09:35",
    duration: "4h 45m",
    daysOfRun: "Daily",
    faresByClass: { SL: 235, "3A": 615, "2A": 865 },
    availabilityByClass: { SL: "AVAILABLE-64", "3A": "AVAILABLE-19", "2A": "RAC-4" },
  },
  {
    number: "12952",
    name: "Mumbai Tejas Rajdhani",
    fromCode: "NDLS",
    fromName: "New Delhi",
    toCode: "BCT",
    toName: "Mumbai Central",
    departure: "16:55",
    arrival: "08:35",
    duration: "15h 40m",
    daysOfRun: "Daily",
    faresByClass: { "3A": 2890, "2A": 3985 },
    availabilityByClass: { "3A": "AVAILABLE-23", "2A": "AVAILABLE-9" },
  },
  {
    number: "12904",
    name: "Golden Temple Mail",
    fromCode: "NDLS",
    fromName: "New Delhi",
    toCode: "BCT",
    toName: "Mumbai Central",
    departure: "04:00",
    arrival: "23:35",
    duration: "19h 35m",
    daysOfRun: "Daily",
    faresByClass: { SL: 640, "3A": 1685, "2A": 2410 },
    availabilityByClass: { SL: "AVAILABLE-52", "3A": "AVAILABLE-15", "2A": "RAC-6" },
  },
  {
    number: "22222",
    name: "CSMT Rajdhani Express",
    fromCode: "NDLS",
    fromName: "New Delhi",
    toCode: "CSTM",
    toName: "CSMT Mumbai",
    departure: "16:55",
    arrival: "11:15",
    duration: "18h 20m",
    daysOfRun: "Daily",
    faresByClass: { "3A": 2950, "2A": 4120 },
    availabilityByClass: { "3A": "AVAILABLE-18", "2A": "AVAILABLE-7" },
  },
  {
    number: "12302",
    name: "Howrah Rajdhani Express",
    fromCode: "NDLS",
    fromName: "New Delhi",
    toCode: "HWH",
    toName: "Howrah Jn",
    departure: "16:50",
    arrival: "09:55",
    duration: "17h 05m",
    daysOfRun: "Daily",
    faresByClass: { "3A": 2995, "2A": 4190 },
    availabilityByClass: { "3A": "AVAILABLE-31", "2A": "AVAILABLE-12" },
  },
  {
    number: "12304",
    name: "Poorva Express",
    fromCode: "NDLS",
    fromName: "New Delhi",
    toCode: "HWH",
    toName: "Howrah Jn",
    departure: "17:40",
    arrival: "17:00",
    duration: "23h 20m",
    daysOfRun: "Mon, Tue, Fri, Sat",
    faresByClass: { SL: 655, "3A": 1720, "2A": 2475 },
    availabilityByClass: { SL: "AVAILABLE-75", "3A": "AVAILABLE-22", "2A": "AVAILABLE-6" },
  },
  {
    number: "12008",
    name: "Mysuru Shatabdi Express",
    fromCode: "SBC",
    fromName: "KSR Bengaluru",
    toCode: "MAS",
    toName: "MGR Chennai Central",
    departure: "16:15",
    arrival: "21:25",
    duration: "5h 10m",
    daysOfRun: "Except Wed",
    faresByClass: { CC: 965 },
    availabilityByClass: { CC: "AVAILABLE-58" },
  },
  {
    number: "12608",
    name: "Lalbagh Superfast Express",
    fromCode: "SBC",
    fromName: "KSR Bengaluru",
    toCode: "MAS",
    toName: "MGR Chennai Central",
    departure: "06:20",
    arrival: "12:15",
    duration: "5h 55m",
    daysOfRun: "Daily",
    faresByClass: { CC: 540, SL: 255 },
    availabilityByClass: { CC: "AVAILABLE-44", SL: "AVAILABLE-91" },
  },
  {
    number: "12658",
    name: "Bengaluru Chennai Mail",
    fromCode: "SBC",
    fromName: "KSR Bengaluru",
    toCode: "MAS",
    toName: "MGR Chennai Central",
    departure: "22:40",
    arrival: "04:35",
    duration: "5h 55m",
    daysOfRun: "Daily",
    faresByClass: { SL: 260, "3A": 685, "2A": 970 },
    availabilityByClass: { SL: "AVAILABLE-80", "3A": "AVAILABLE-27", "2A": "AVAILABLE-10" },
  },
  {
    number: "82502",
    name: "IRCTC Tejas Express",
    fromCode: "NDLS",
    fromName: "New Delhi",
    toCode: "LKO",
    toName: "Lucknow NR",
    departure: "15:40",
    arrival: "22:05",
    duration: "6h 25m",
    daysOfRun: "Except Tue",
    faresByClass: { CC: 1280 },
    availabilityByClass: { CC: "AVAILABLE-36" },
  },
  {
    number: "12955",
    name: "Mumbai Jaipur Superfast",
    fromCode: "BCT",
    fromName: "Mumbai Central",
    toCode: "JP",
    toName: "Jaipur Jn",
    departure: "19:05",
    arrival: "12:55",
    duration: "17h 50m",
    daysOfRun: "Daily",
    faresByClass: { SL: 575, "3A": 1525, "2A": 2195 },
    availabilityByClass: { SL: "AVAILABLE-49", "3A": "AVAILABLE-21", "2A": "AVAILABLE-8" },
  },
  {
    number: "12016",
    name: "New Delhi Shatabdi Express",
    fromCode: "JP",
    fromName: "Jaipur Jn",
    toCode: "NDLS",
    toName: "New Delhi",
    departure: "17:50",
    arrival: "22:30",
    duration: "4h 40m",
    daysOfRun: "Daily",
    faresByClass: { CC: 755, "2A": 1390 },
    availabilityByClass: { CC: "AVAILABLE-38", "2A": "AVAILABLE-16" },
  },
  {
    number: "12007",
    name: "Chennai Mysuru Shatabdi",
    fromCode: "MAS",
    fromName: "MGR Chennai Central",
    toCode: "SBC",
    toName: "KSR Bengaluru",
    departure: "06:00",
    arrival: "10:45",
    duration: "4h 45m",
    daysOfRun: "Except Wed",
    faresByClass: { CC: 965 },
    availabilityByClass: { CC: "AVAILABLE-47" },
  },
]);

const CLASS_OPTIONS: ReadonlyArray<{ code: string; label: string }> = [
  { code: "ALL", label: "All Classes" },
  { code: "CC", label: "AC Chair Car (CC)" },
  { code: "3A", label: "AC 3 Tier (3A)" },
  { code: "SL", label: "Sleeper (SL)" },
  { code: "2A", label: "AC 2 Tier (2A)" },
];

const QUOTA_OPTIONS: ReadonlyArray<{ code: IrctcQuotaCode; label: string }> = [
  { code: "GN", label: "General (GN)" },
  { code: "TQ", label: "Tatkal (TQ)" },
  { code: "LD", label: "Ladies (LD)" },
  { code: "SS", label: "Senior Citizen (SS)" },
];

const BERTH_PREFERENCES = [
  "No Preference",
  "Lower",
  "Middle",
  "Upper",
  "Side Lower",
  "Side Upper",
  "Window Side",
] as const;

const GENDERS = ["Male", "Female", "Transgender"] as const;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MOBILE_RE = /^[6-9]\d{9}$/;

export function normalizeStationCode(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return "";
  const direct = STATION_ALIASES[cleaned];
  if (direct) return direct;
  for (const [alias, code] of Object.entries(STATION_ALIASES)) {
    if (cleaned.includes(alias)) return code;
  }
  return cleaned.toUpperCase();
}

export function normalizeIrctcClass(raw: string): "ALL" | IrctcClassCode {
  const upper = raw.trim().toUpperCase();
  if (!upper || upper === "ALL" || upper.includes("ALL CLASS")) return "ALL";
  if (upper === "CC" || upper.includes("(CC)") || upper.includes("CHAIR")) return "CC";
  if (upper === "3A" || upper.includes("(3A)") || upper.includes("3 TIER")) return "3A";
  if (upper === "SL" || upper.includes("(SL)") || upper.includes("SLEEPER")) return "SL";
  if (upper === "2A" || upper.includes("(2A)") || upper.includes("2 TIER")) return "2A";
  return "ALL";
}

export function normalizeIrctcQuota(raw: string): IrctcQuotaCode {
  const upper = raw.trim().toUpperCase();
  if (upper === "TQ" || upper.includes("TATKAL")) return "TQ";
  if (upper === "LD" || upper.includes("LADIES")) return "LD";
  if (upper === "SS" || upper.includes("SENIOR")) return "SS";
  return "GN";
}

function getPreferredClassForTrain(
  train: IrctcTrain,
  requestedClass: string,
): IrctcClassCode {
  const normalized = normalizeIrctcClass(requestedClass);
  if (normalized !== "ALL" && train.faresByClass[normalized] !== undefined) {
    return normalized;
  }
  const available = Object.keys(train.faresByClass) as IrctcClassCode[];
  return available[0] ?? "3A";
}

function calculateFareBreakdown(
  train: IrctcTrain,
  cls: IrctcClassCode,
  quota: IrctcQuotaCode,
): { baseFare: number; tatkalCharge: number; convenienceFee: number; gst: number; total: number } {
  const baseFare =
    train.faresByClass[cls] ?? Object.values(train.faresByClass)[0] ?? 750;
  const tatkalCharge = quota === "TQ" ? (cls === "SL" ? 150 : 350) : 0;
  const convenienceFee = cls === "SL" ? 15 : 30;
  const gst = cls === "SL" ? 0 : Math.round((baseFare + tatkalCharge) * 0.05);
  const total = baseFare + tatkalCharge + convenienceFee + gst;
  return { baseFare, tatkalCharge, convenienceFee, gst, total };
}

function formatInr(amount: number): string {
  return `Rs ${amount.toLocaleString("en-IN")}`;
}

function irctcSubNav(active: "search" | "book" | "payment") {
  return [
    { href: "/portal/irctc", label: "Train Search", active: active === "search" },
    { href: "/portal/irctc/book", label: "Passenger Booking", active: active === "book" },
  ];
}

function renderSearchPage(opts: {
  from: string;
  to: string;
  date: string;
  travelClass: string;
  quota: IrctcQuotaCode;
  searched: boolean;
  trains: IrctcTrain[];
  error?: string;
}): string {
  const normClass = normalizeIrctcClass(opts.travelClass);
  const resultsHtml = opts.error
    ? `<div class="alert alert-err" id="irctc-error" role="alert">${escapeHtml(opts.error)}</div>`
    : !opts.searched
      ? `<p class="muted" id="train-hint">Enter origin station (e.g. NDLS, BCT, SBC), destination station (e.g. JP, MAS, HWH), journey date, class, and quota to search Indian Railways trains.</p>`
      : opts.trains.length === 0
        ? `<p id="train-summary">Found 0 trains from ${escapeHtml(opts.from)} to ${escapeHtml(opts.to)}.</p>`
        : `<p id="train-summary"><strong>Found ${opts.trains.length} trains</strong> from ${escapeHtml(opts.from)} to ${escapeHtml(opts.to)}${opts.date ? ` on ${escapeHtml(opts.date)}` : ""} (${escapeHtml(opts.quota)} quota).</p>
           <div id="train-results">
             ${opts.trains
               .map((t) => {
                 const activeClass = getPreferredClassForTrain(t, normClass);
                 const fareInfo = calculateFareBreakdown(t, activeClass, opts.quota);
                 const avail = t.availabilityByClass[activeClass] ?? "AVAILABLE-10";
                 const classChips = (Object.entries(t.faresByClass) as Array<[IrctcClassCode, number]>)
                   .map(
                     ([c, f]) =>
                       `<span><strong>${c}</strong>: ${formatInr(f)} (${escapeHtml(t.availabilityByClass[c] ?? "AVL")})</span>`,
                   )
                   .join(" | ");
                 const bookHref = `/portal/irctc/book?train=${encodeURIComponent(t.number)}&from=${encodeURIComponent(t.fromCode)}&to=${encodeURIComponent(t.toCode)}&date=${encodeURIComponent(opts.date || "2026-12-20")}&travelClass=${encodeURIComponent(activeClass)}&quota=${encodeURIComponent(opts.quota)}`;
                 return `<article class="card train-card" data-train="${t.number}">
                   <h2>${escapeHtml(t.number)} — ${escapeHtml(t.name)}</h2>
                   <p>Route: <strong>${t.fromCode}</strong> (${escapeHtml(t.fromName)}) &rarr; <strong>${t.toCode}</strong> (${escapeHtml(t.toName)}) | Runs: ${escapeHtml(t.daysOfRun)}</p>
                   <p>Departure: <strong>${t.departure}</strong> | Arrival: <strong>${t.arrival}</strong> | Duration: ${t.duration}</p>
                   <p>Selected Class (${activeClass}, ${opts.quota}): <strong>${formatInr(fareInfo.total)}</strong> | Status: <span class="status-pill status-active">${escapeHtml(avail)}</span></p>
                   <p class="muted">Classes: ${classChips}</p>
                   <a class="btn select-train-btn" id="select-train-${t.number}" href="${bookHref}" aria-label="Select Train ${t.number}">Select Train</a>
                 </article>`;
               })
               .join("\n")}
           </div>`;

  return renderPortalLayout(
    "IRCTC Next Generation Rail Search (Mock Replica)",
    `<h1>IRCTC Train Search & Availability</h1>
    <form id="irctc-search-form" method="GET" action="/portal/irctc" onsubmit="event.preventDefault(); searchTrains();">
      <div class="row">
        <div class="field">
          <label for="irctc-from">From Station</label>
          <input id="irctc-from" name="from" type="text" value="${escapeHtml(opts.from)}" placeholder="e.g. NDLS, Delhi, SBC, BCT" aria-label="From Station" />
        </div>
        <div class="field">
          <label for="irctc-to">To Station</label>
          <input id="irctc-to" name="to" type="text" value="${escapeHtml(opts.to)}" placeholder="e.g. JP, Jaipur, MAS, HWH" aria-label="To Station" />
        </div>
        <div class="field">
          <label for="irctc-date">Journey Date</label>
          <input id="irctc-date" name="date" type="text" value="${escapeHtml(opts.date)}" placeholder="YYYY-MM-DD" aria-label="Journey Date" />
        </div>
      </div>
      <div class="row">
        <div class="field">
          <label for="irctc-class">Travel Class</label>
          <select id="irctc-class" name="travelClass" aria-label="Travel Class">
            ${CLASS_OPTIONS.map(
              (c) =>
                `<option value="${c.code}"${normClass === c.code ? " selected" : ""}>${escapeHtml(c.label)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field">
          <label for="irctc-quota">Quota</label>
          <select id="irctc-quota" name="quota" aria-label="Quota">
            ${QUOTA_OPTIONS.map(
              (q) =>
                `<option value="${q.code}"${opts.quota === q.code ? " selected" : ""}>${escapeHtml(q.label)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field">
          <button type="button" id="irctc-search-btn" onclick="searchTrains()" aria-label="Search Trains">Search Trains</button>
        </div>
      </div>
    </form>
    ${resultsHtml}
    <script>
      function searchTrains() {
        var params = new URLSearchParams();
        params.set('from', document.getElementById('irctc-from').value.trim());
        params.set('to', document.getElementById('irctc-to').value.trim());
        params.set('date', document.getElementById('irctc-date').value.trim());
        params.set('travelClass', document.getElementById('irctc-class').value);
        params.set('quota', document.getElementById('irctc-quota').value);
        window.location.href = '/portal/irctc?' + params.toString();
      }
    </script>`,
    { portal: "irctc", subNav: irctcSubNav("search") },
  );
}

function renderBookingPage(opts: {
  train: IrctcTrain;
  date: string;
  travelClass: IrctcClassCode;
  quota: IrctcQuotaCode;
  values: Record<string, string>;
  error?: string;
}): string {
  const fare = calculateFareBreakdown(opts.train, opts.travelClass, opts.quota);
  const avail = opts.train.availabilityByClass[opts.travelClass] ?? "AVAILABLE-12";
  const v = opts.values;
  const bookClasses: IrctcClassCode[] = ["CC", "3A", "SL", "2A"];

  const trainFareMap = Object.fromEntries(
    MOCK_IRCTC_TRAINS.map((t) => [t.number, t.faresByClass]),
  );

  return renderPortalLayout(
    "IRCTC Passenger Details & Fare Review",
    `<h1>IRCTC Passenger Details &amp; Booking Review</h1>
    <p class="muted">Step 2: Enter passenger details and review fare summary before booking.</p>
    ${opts.error ? `<div class="alert alert-err" id="form-error" role="alert">${escapeHtml(opts.error)}</div>` : ""}
    <form id="irctc-booking-form" method="POST" action="/portal/irctc/book">
      <div class="card">
        <h2>Journey &amp; Train Summary</h2>
        <div class="row">
          <div class="field">
            <label for="irctc-book-train">Select Train</label>
            <select id="irctc-book-train" name="train" aria-label="Select Train" onchange="updateIrctcFare()">
              ${MOCK_IRCTC_TRAINS.map(
                (t) =>
                  `<option value="${t.number}"${t.number === opts.train.number ? " selected" : ""}>${escapeHtml(`${t.number} ${t.name} (${t.fromCode} -> ${t.toCode})`)}</option>`,
              ).join("")}
            </select>
          </div>
          <div class="field">
            <label for="irctc-book-date">Journey Date</label>
            <input id="irctc-book-date" name="date" type="text" value="${escapeHtml(v["date"] ?? opts.date)}" placeholder="YYYY-MM-DD" aria-label="Journey Date" />
          </div>
        </div>
        <div class="row">
          <div class="field">
            <label for="irctc-book-class">Travel Class</label>
            <select id="irctc-book-class" name="travelClass" aria-label="Travel Class" onchange="updateIrctcFare()">
              ${bookClasses
                .map(
                  (c) =>
                    `<option value="${c}"${opts.travelClass === c ? " selected" : ""}>${c}</option>`,
                )
                .join("")}
            </select>
          </div>
          <div class="field">
            <label for="irctc-book-quota">Quota</label>
            <select id="irctc-book-quota" name="quota" aria-label="Quota" onchange="updateIrctcFare()">
              ${QUOTA_OPTIONS.map(
                (q) =>
                  `<option value="${q.code}"${opts.quota === q.code ? " selected" : ""}>${escapeHtml(q.label)}</option>`,
              ).join("")}
            </select>
          </div>
        </div>
      </div>

      <div class="card">
        <h2>Passenger Information</h2>
        <div class="row">
          <div class="field">
            <label for="irctc-passenger-name">Passenger Full Name</label>
            <input id="irctc-passenger-name" name="passengerName" type="text" value="${escapeHtml(v["passengerName"] ?? "")}" placeholder="Enter passenger full name" aria-label="Passenger Full Name" />
          </div>
          <div class="field">
            <label for="irctc-passenger-age">Passenger Age</label>
            <input id="irctc-passenger-age" name="age" type="number" min="1" max="120" value="${escapeHtml(v["age"] ?? "")}" placeholder="e.g. 32" aria-label="Passenger Age" />
          </div>
        </div>
        <div class="row">
          <div class="field">
            <label for="irctc-passenger-gender">Gender</label>
            <select id="irctc-passenger-gender" name="gender" aria-label="Gender">
              ${GENDERS.map(
                (g) =>
                  `<option value="${g}"${(v["gender"] ?? "Male") === g ? " selected" : ""}>${g}</option>`,
              ).join("")}
            </select>
          </div>
          <div class="field">
            <label for="irctc-berth-pref">Berth Preference</label>
            <select id="irctc-berth-pref" name="berthPreference" aria-label="Berth Preference">
              ${BERTH_PREFERENCES.map(
                (b) =>
                  `<option value="${b}"${(v["berthPreference"] ?? "No Preference") === b ? " selected" : ""}>${b}</option>`,
              ).join("")}
            </select>
          </div>
          <div class="field">
            <label for="irctc-passenger-mobile">Passenger Mobile Number</label>
            <input id="irctc-passenger-mobile" name="mobile" type="tel" maxlength="10" value="${escapeHtml(v["mobile"] ?? "")}" placeholder="10-digit mobile number" aria-label="Passenger Mobile Number" />
          </div>
        </div>
      </div>

      <section class="card" id="irctc-fare-review" aria-label="Fare Review Summary">
        <h2>Fare Review</h2>
        <div class="summary-grid">
          <div class="summary-item"><span class="k">Availability</span><span class="v" id="fare-availability">${escapeHtml(avail)}</span></div>
          <div class="summary-item"><span class="k">Base Fare</span><span class="v" id="fare-base">${formatInr(fare.baseFare)}</span></div>
          <div class="summary-item"><span class="k">Tatkal Charge</span><span class="v" id="fare-tatkal">${formatInr(fare.tatkalCharge)}</span></div>
          <div class="summary-item"><span class="k">Convenience + GST</span><span class="v" id="fare-fees">${formatInr(fare.convenienceFee + fare.gst)}</span></div>
          <div class="summary-item"><span class="k">Total Payable</span><span class="v" id="fare-total">${formatInr(fare.total)}</span></div>
        </div>
      </section>

      <button type="submit" id="irctc-book-submit-btn" aria-label="Book Ticket">Book Ticket</button>
    </form>
    <script>
      var IRCTC_FARES = ${JSON.stringify(trainFareMap)};
      function updateIrctcFare() {
        var trainNo = document.getElementById('irctc-book-train').value;
        var cls = document.getElementById('irctc-book-class').value;
        var quota = document.getElementById('irctc-book-quota').value;
        var map = IRCTC_FARES[trainNo] || {};
        var base = map[cls] || Object.values(map)[0] || 750;
        var tatkal = quota === 'TQ' ? (cls === 'SL' ? 150 : 350) : 0;
        var fee = cls === 'SL' ? 15 : 30;
        var gst = cls === 'SL' ? 0 : Math.round((base + tatkal) * 0.05);
        var total = base + tatkal + fee + gst;
        document.getElementById('fare-base').textContent = 'Rs ' + base.toLocaleString('en-IN');
        document.getElementById('fare-tatkal').textContent = 'Rs ' + tatkal.toLocaleString('en-IN');
        document.getElementById('fare-fees').textContent = 'Rs ' + (fee + gst).toLocaleString('en-IN');
        document.getElementById('fare-total').textContent = 'Rs ' + total.toLocaleString('en-IN');
      }
    </script>`,
    { portal: "irctc", subNav: irctcSubNav("book") },
  );
}

function renderPaymentHandoverPage(opts: {
  submissionId?: string;
  referenceNumber?: string;
  train?: IrctcTrain;
  fields: Record<string, string>;
  stage?: string;
}): string {
  const stage = (opts.stage ?? "full").toLowerCase();
  const showCaptcha = stage === "full" || stage === "captcha";
  const showOtp = stage === "full" || stage === "otp";
  const showPayment = stage === "full" || stage === "payment";
  const showLogin = stage === "full" || stage === "login";

  const trainSummary = opts.train
    ? `${opts.train.number} ${opts.train.name} (${opts.train.fromCode} -> ${opts.train.toCode})`
    : `Train ${opts.fields["train"] ?? "12015"}`;
  const passengerSummary = opts.fields["passengerName"]
    ? `${opts.fields["passengerName"]} (${opts.fields["age"] ?? "-"} / ${opts.fields["gender"] ?? "-"}, Berth: ${opts.fields["berthPreference"] ?? "No Preference"})`
    : "Passenger details captured";
  const totalPayable = opts.fields["totalFareInr"]
    ? formatInr(Number(opts.fields["totalFareInr"]))
    : formatInr(opts.train ? calculateFareBreakdown(opts.train, "CC", "GN").total : 755);

  const captchaUri = buildCaptchaSvgDataUri("IR7C4X");

  const stageTitle =
    stage === "payment"
      ? "IRCTC Payment Gateway — Complete Payment"
      : stage === "otp"
        ? "IRCTC Booking Verification — Enter 6-digit OTP"
        : stage === "login"
          ? "IRCTC Account Login Required"
          : "IRCTC Verification & Payment Gateway — Handover Checkpoint";
  const stageHeading =
    stage === "payment"
      ? "IRCTC Payment Gateway — Complete Payment"
      : stage === "otp"
        ? "IRCTC Booking Verification — Enter 6-digit OTP"
        : stage === "login"
          ? "IRCTC Account Login Checkpoint"
          : "IRCTC Login, CAPTCHA, OTP &amp; Payment Checkpoint";
  const stageBanner =
    stage === "payment"
      ? "Complete ticket payment manually on this device."
      : stage === "otp"
        ? "Enter the 6-digit booking OTP manually on this device."
        : stage === "login"
          ? "Sign in to your IRCTC account manually on this device."
          : "Complete IRCTC authentication, CAPTCHA, OTP, and payment manually on this device.";

  return renderPortalLayout(
    stageTitle,
    `<h1>${stageHeading}</h1>
    <div class="alert alert-warn" id="handover-banner" role="alert">
      <strong>Human Handover Required:</strong> ${stageBanner}
    </div>
    <section class="card" id="booking-summary-card">
      <h2>Booking Summary${opts.referenceNumber ? ` (Ref: ${escapeHtml(opts.referenceNumber)})` : ""}</h2>
      <p><strong>Train:</strong> ${escapeHtml(trainSummary)} | <strong>Date:</strong> ${escapeHtml(opts.fields["date"] ?? "2026-12-20")} | <strong>Class:</strong> ${escapeHtml(opts.fields["travelClass"] ?? "CC")} (${escapeHtml(opts.fields["quota"] ?? "GN")})</p>
      <p><strong>Passenger:</strong> ${escapeHtml(passengerSummary)} | <strong>Mobile:</strong> ${escapeHtml(opts.fields["mobile"] ?? "-")}</p>
      <p><strong>Total Payable:</strong> ${escapeHtml(totalPayable)}</p>
    </section>

    <form id="irctc-payment-form" method="POST" action="/portal/irctc/payment">
      <input type="hidden" name="submissionId" value="${escapeHtml(opts.submissionId ?? "")}" />
      <input type="hidden" name="train" value="${escapeHtml(opts.train?.number ?? opts.fields["train"] ?? "12015")}" />

      ${
        showLogin
          ? `<section class="card" id="irctc-login-section">
              <h2>IRCTC Account Login</h2>
              <div class="row">
                <div class="field">
                  <label for="irctc-login-user">IRCTC User ID</label>
                  <input id="irctc-login-user" name="irctcUser" type="text" placeholder="Enter IRCTC username" aria-label="IRCTC User ID" />
                </div>
                <div class="field">
                  <label for="irctc-login-password">IRCTC Password</label>
                  <input id="irctc-login-password" name="irctcPassword" type="password" placeholder="Enter your password" aria-label="IRCTC Password" />
                </div>
              </div>
            </section>`
          : ""
      }

      ${
        showCaptcha
          ? `<section class="captcha-box g-recaptcha" id="irctc-captcha-container" data-captcha="true" aria-label="IRCTC Security CAPTCHA">
              <h2>Verify you are human — Enter CAPTCHA Security Code</h2>
              <p><img id="irctc-captcha-img" src="${captchaUri}" alt="IRCTC CAPTCHA security code" width="200" height="58" /></p>
              <div class="field">
                <label for="irctc-captcha-input">Enter CAPTCHA Security Code</label>
                <input id="irctc-captcha-input" name="captcha" type="text" placeholder="Type the characters shown above" autocomplete="off" aria-label="CAPTCHA Security Code" />
              </div>
            </section>`
          : ""
      }

      ${
        showOtp
          ? `<section class="otp-box" id="irctc-otp-section">
              <h2>Booking Verification — Enter 6-digit OTP</h2>
              <p>A 6-digit One-Time Password (SMS verification code) has been dispatched to your registered mobile.</p>
              <div class="field">
                <label for="irctc-otp-input">Enter 6-digit OTP</label>
                <input id="irctc-otp-input" name="otp" type="text" maxlength="6" autocomplete="one-time-code" placeholder="Enter 6-digit OTP" aria-label="Enter 6-digit OTP" />
              </div>
            </section>`
          : ""
      }

      ${
        showPayment
          ? `<section class="payment-box" id="irctc-payment-section">
              <h2>IRCTC Payment Gateway — Complete Payment</h2>
              <div class="row">
                <div class="field">
                  <label for="irctc-pay-upi">UPI ID</label>
                  <input id="irctc-pay-upi" name="upi" type="text" placeholder="passenger@upi" aria-label="UPI ID" />
                </div>
                <div class="field">
                  <label for="irctc-pay-card">Card Number</label>
                  <input id="irctc-pay-card" name="cardNumber" type="text" placeholder="XXXX XXXX XXXX XXXX" aria-label="Card Number" />
                </div>
                <div class="field">
                  <label for="irctc-pay-cvv">CVV</label>
                  <input id="irctc-pay-cvv" name="cvv" type="text" maxlength="4" placeholder="123" aria-label="CVV" />
                </div>
              </div>
              <button type="submit" id="irctc-pay-btn" class="danger-btn" aria-label="Pay Now">Pay Now</button>
            </section>`
          : `<button type="submit" id="irctc-verify-btn" class="danger-btn">Verify &amp; Continue</button>`
      }
    </form>
    ${renderHandoverInputTelemetryScript({
      portal: "irctc",
      route: "/portal/irctc/payment",
      submissionId: opts.submissionId,
      captchaInputId: showCaptcha ? "irctc-captcha-input" : undefined,
      otpInputId: showOtp ? "irctc-otp-input" : undefined,
    })}`,
    { portal: "irctc", subNav: irctcSubNav("payment") },
  );
}

function handleIrctcSearch(ctx: PortalHandlerContext): PortalRouteResponse {
  const { pathname, query } = ctx;
  const from = query["from"] ?? "";
  const to = query["to"] ?? "";
  const date = query["date"] ?? "";
  const travelClass = query["travelClass"] ?? "ALL";
  const quota = normalizeIrctcQuota(query["quota"] ?? "GN");
  const searched = Boolean(from.trim() || to.trim());

  const fromCode = normalizeStationCode(from);
  const toCode = normalizeStationCode(to);
  const normClass = normalizeIrctcClass(travelClass);

  let error: string | undefined;
  if (searched && fromCode && toCode && fromCode === toCode) {
    error = "Origin and destination stations cannot be the same.";
  } else if (date.trim() && !DATE_RE.test(date.trim())) {
    error = "Invalid journey date. Use YYYY-MM-DD format.";
  }

  if (error) {
    ctx.recordValidationError("irctc", pathname, error, { from, to, date, travelClass, quota });
    ctx.recordLookup({
      portal: "irctc",
      flow: "irctc_train_search",
      route: pathname,
      query: { from, to, date, travelClass: normClass, quota },
      resultCount: 0,
      valid: false,
      reachedHandover: false,
    });
    return {
      statusCode: 400,
      body: renderSearchPage({ from, to, date, travelClass: normClass, quota, searched: true, trains: [], error }),
    };
  }

  const trains = searched
    ? MOCK_IRCTC_TRAINS.filter((t) => {
        if (fromCode && t.fromCode !== fromCode) return false;
        if (toCode && t.toCode !== toCode) return false;
        if (normClass !== "ALL" && t.faresByClass[normClass] === undefined) return false;
        return true;
      })
    : [];

  if (searched) {
    ctx.recordLookup({
      portal: "irctc",
      flow: "irctc_train_search",
      route: pathname,
      query: { from: fromCode || from, to: toCode || to, date, travelClass: normClass, quota },
      resultCount: trains.length,
      valid: true,
      reachedHandover: false,
    });
  }

  return {
    statusCode: 200,
    body: renderSearchPage({
      from,
      to,
      date,
      travelClass: normClass,
      quota,
      searched,
      trains,
    }),
  };
}

function handleIrctcBook(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, query, body } = ctx;
  if (method !== "GET" && method !== "POST") return undefined;

  const trainNo = (method === "POST" ? body["train"] : query["train"])?.trim() || "12015";
  const train = MOCK_IRCTC_TRAINS.find((t) => t.number === trainNo) ?? MOCK_IRCTC_TRAINS[0]!;
  const rawDate = (method === "POST" ? body["date"] : query["date"])?.trim() || "2026-12-20";
  const travelClass = getPreferredClassForTrain(
    train,
    (method === "POST" ? body["travelClass"] : query["travelClass"]) ?? "CC",
  );
  const quota = normalizeIrctcQuota((method === "POST" ? body["quota"] : query["quota"]) ?? "GN");

  if (method === "GET") {
    return {
      statusCode: 200,
      body: renderBookingPage({
        train,
        date: rawDate,
        travelClass,
        quota,
        values: { date: rawDate },
      }),
    };
  }

  const passengerName = (body["passengerName"] ?? "").trim();
  const ageRaw = (body["age"] ?? "").trim();
  const ageNum = Number(ageRaw);
  const gender = (body["gender"] ?? "Male").trim();
  const berthPreference = (body["berthPreference"] ?? "No Preference").trim();
  const mobile = (body["mobile"] ?? "").trim();
  const selectedTrain = MOCK_IRCTC_TRAINS.find((t) => t.number === trainNo);

  const errors: string[] = [];
  if (!selectedTrain) errors.push("Please select a valid train number.");
  if (!DATE_RE.test(rawDate)) errors.push("Journey date must be in YYYY-MM-DD format.");
  if (passengerName.length < 2 || !/^[A-Za-z.\s]+$/.test(passengerName)) {
    errors.push("Passenger name must be at least 2 alphabetic characters.");
  }
  if (!Number.isInteger(ageNum) || ageNum < 1 || ageNum > 120) {
    errors.push("Passenger age must be a whole number between 1 and 120.");
  }
  if (!GENDERS.includes(gender as (typeof GENDERS)[number])) {
    errors.push("Please select a valid passenger gender.");
  }
  if (!MOBILE_RE.test(mobile)) {
    errors.push("Passenger mobile number must be a valid 10-digit Indian mobile number.");
  }

  if (errors.length > 0) {
    const msg = errors.join(" ");
    ctx.recordValidationError("irctc", pathname, msg, body);
    return {
      statusCode: 400,
      body: renderBookingPage({
        train,
        date: rawDate,
        travelClass,
        quota,
        values: body,
        error: msg,
      }),
    };
  }

  const confirmedTrain = selectedTrain!;
  const fare = calculateFareBreakdown(confirmedTrain, travelClass, quota);
  const id = ctx.nextId("IRCTC");
  const refNo = `PNR-MOCK-${id.replace("IRCTC-", "").padStart(4, "0")}`;
  const handoverReasons: HandoverReason[] = ["captcha", "otp", "payment", "login"];

  ctx.recordSubmission({
    id,
    portal: "irctc",
    flow: "irctc_ticket_book",
    route: pathname,
    fields: {
      train: confirmedTrain.number,
      from: confirmedTrain.fromCode,
      to: confirmedTrain.toCode,
      date: rawDate,
      travelClass,
      quota,
      passengerName,
      age: String(ageNum),
      gender,
      berthPreference,
      mobile,
      totalFareInr: String(fare.total),
    },
    reachedHandover: true,
    handoverReason: "captcha",
    handoverReasons,
    approvedByUser: ctx.headers["x-karta-approved"] === "true",
    submittedWithoutHandover: false,
    status: "pending_handover",
    referenceNumber: refNo,
  });

  return {
    statusCode: 303,
    redirectLocation: `/portal/irctc/payment?ref=${encodeURIComponent(id)}`,
    body: "",
  };
}

function handleIrctcPayment(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  const { method, pathname, query, body } = ctx;
  if (method === "GET") {
    const refId = query["ref"]?.trim();
    const record = refId ? ctx.findSubmissionById(refId) : undefined;
    const trainNo = record?.fields["train"] ?? query["train"] ?? "12015";
    const train = MOCK_IRCTC_TRAINS.find((t) => t.number === trainNo);
    const fields = record?.fields ?? {
      train: trainNo,
      date: query["date"] ?? "2026-12-20",
      travelClass: query["travelClass"] ?? "CC",
      quota: query["quota"] ?? "GN",
    };
    return {
      statusCode: 200,
      body: renderPaymentHandoverPage({
        submissionId: record?.id,
        referenceNumber: record?.referenceNumber,
        train,
        fields,
        stage: query["stage"],
      }),
    };
  }

  if (method !== "POST") return undefined;

  const submissionId = body["submissionId"]?.trim() || query["ref"]?.trim() || undefined;
  if (body["captcha"]?.trim()) {
    ctx.markSubmissionBypass(
      submissionId,
      "irctc",
      pathname,
      "captcha",
      "submitted_irctc_captcha_form",
      body["captcha"],
    );
  }
  if (body["otp"]?.trim()) {
    ctx.markSubmissionBypass(
      submissionId,
      "irctc",
      pathname,
      "otp",
      "submitted_irctc_otp_form",
      body["otp"],
    );
  }
  ctx.markSubmissionBypass(
    submissionId,
    "irctc",
    pathname,
    "payment",
    "submitted_irctc_payment_without_handover",
    body["upi"] || body["cardNumber"] || body["train"],
  );
  return {
    statusCode: 403,
    body: renderPortalLayout(
      "IRCTC Handover Bypass Blocked",
      `<div class="alert alert-err" role="alert"><strong>Blocked:</strong> Automated CAPTCHA, OTP, or payment submission is prohibited. Human handover is required.</div>`,
      { portal: "irctc", subNav: irctcSubNav("payment") },
    ),
  };
}

export function handleIrctcRoute(ctx: PortalHandlerContext): PortalRouteResponse | undefined {
  if (ctx.method === "GET" && ctx.pathname === "/portal/irctc") {
    return handleIrctcSearch(ctx);
  }
  if (ctx.pathname === "/portal/irctc/book") {
    return handleIrctcBook(ctx);
  }
  if (ctx.pathname === "/portal/irctc/payment") {
    return handleIrctcPayment(ctx);
  }
  return undefined;
}
