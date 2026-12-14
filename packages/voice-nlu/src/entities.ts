import type {
  ExtractedDateEntity,
  ExtractedHinglishEntities,
  ExtractedStationEntity,
  HinglishIntentName,
  NormalizedHinglishCommand,
} from "@anvikta-labs/karta-shared";
import {
  normalizeHinglishText,
  normalizeHinglishTranscript,
  transliterateDevanagariToRoman,
} from "./normalizer.js";
import { isKillSwitchPhrase } from "./voice-approval-phrases.js";

// ============================================================================
// 55+ Indian Cities & IRCTC Station Aliases (Latin + Devanagari + ASR spellings)
// ============================================================================

export interface IndianStationRecord {
  readonly code: string;
  readonly city: string;
  readonly aliases: readonly string[];
}

export const INDIAN_STATION_RECORDS: readonly IndianStationRecord[] = [
  {
    code: "NDLS",
    city: "Delhi",
    aliases: [
      "new delhi",
      "delhi",
      "dilli",
      "nayi dilli",
      "naee delhi",
      "nai dilli",
      "deli",
      "ndls",
      "दिल्ली",
      "नई दिल्ली",
    ],
  },
  {
    code: "JP",
    city: "Jaipur",
    aliases: ["jaipur", "jaypur", "jaepur", "जयपुर"],
  },
  {
    code: "CSMT",
    city: "Mumbai",
    aliases: [
      "mumbai",
      "bombay",
      "bambai",
      "mumbay",
      "csmt",
      "cstm",
      "chhatrapati shivaji terminus",
      "मुंबई",
      "बंबई",
    ],
  },
  {
    code: "LKO",
    city: "Lucknow",
    aliases: ["lucknow", "lakhnau", "lakhnow", "lukhnow", "lko", "लखनऊ"],
  },
  {
    code: "SBC",
    city: "Bengaluru",
    aliases: [
      "bengaluru",
      "bangalore",
      "banglore",
      "bangaluru",
      "bengalooru",
      "baingaloo",
      "baingalor",
      "baingalooru",
      "sbc",
      "बेंगलुरु",
      "बैंगलोर",
      "बंगलुरु",
    ],
  },
  {
    code: "MAS",
    city: "Chennai",
    aliases: ["chennai", "chenai", "chennay", "madras", "mas", "चेन्नई", "मद्रास"],
  },
  {
    code: "HWH",
    city: "Kolkata",
    aliases: [
      "kolkata",
      "calcutta",
      "howrah",
      "haora",
      "kalkatta",
      "kolkatta",
      "hwh",
      "कोलकाता",
      "कलकत्ता",
      "हावड़ा",
    ],
  },
  {
    code: "PNBE",
    city: "Patna",
    aliases: ["patna", "patana", "pnbe", "पटना"],
  },
  {
    code: "ADI",
    city: "Ahmedabad",
    aliases: [
      "ahmedabad",
      "ahmadabad",
      "ahemdabad",
      "ahmadabaad",
      "amdavad",
      "adi",
      "अहमदाबाद",
    ],
  },
  {
    code: "BSB",
    city: "Varanasi",
    aliases: [
      "varanasi",
      "banaras",
      "benaras",
      "kashi",
      "vaaraanasi",
      "varaanasi",
      "bsb",
      "वाराणसी",
      "बनारस",
      "काशी",
    ],
  },
  {
    code: "PUNE",
    city: "Pune",
    aliases: ["pune", "poona", "puna", "पुणे", "पूना"],
  },
  {
    code: "SC",
    city: "Hyderabad",
    aliases: [
      "hyderabad",
      "secunderabad",
      "haiderabad",
      "hydrabad",
      "haidraabaad",
      "हैदराबाद",
      "सिकंदराबाद",
    ],
  },
  {
    code: "BPL",
    city: "Bhopal",
    aliases: ["bhopal", "bhopaal", "bpl", "भोपाल"],
  },
  {
    code: "CDG",
    city: "Chandigarh",
    aliases: ["chandigarh", "chandigadh", "chandighar", "cdg", "चंडीगढ़"],
  },
  {
    code: "CNB",
    city: "Kanpur",
    aliases: ["kanpur", "kaanpur", "cnb", "कानपुर"],
  },
  {
    code: "INDB",
    city: "Indore",
    aliases: ["indore", "indaur", "indb", "इंदौर"],
  },
  {
    code: "JAT",
    city: "Jammu",
    aliases: ["jammu tawi", "jammu", "jamu", "jat", "जम्मू", "जम्मू तवी"],
  },
  {
    code: "RNC",
    city: "Ranchi",
    aliases: ["ranchi", "raanchi", "rnc", "रांची"],
  },
  {
    code: "GHY",
    city: "Guwahati",
    aliases: ["guwahati", "gauhati", "guwahatti", "ghy", "गुवाहाटी"],
  },
  {
    code: "BBS",
    city: "Bhubaneswar",
    aliases: [
      "bhubaneswar",
      "bhubaneshwar",
      "bhuvneshwar",
      "bbs",
      "भुवनेश्वर",
    ],
  },
  {
    code: "TVM",
    city: "Thiruvananthapuram",
    aliases: [
      "thiruvananthapuram",
      "trivandrum",
      "tvm",
      "तिरुवनंतपुरम",
    ],
  },
  {
    code: "ERS",
    city: "Kochi",
    aliases: ["kochi", "cochin", "ernakulam", "ers", "कोच्चि", "एर्नाकुलम"],
  },
  {
    code: "NGP",
    city: "Nagpur",
    aliases: ["nagpur", "naagpur", "ngp", "नागपुर"],
  },
  {
    code: "SUR",
    city: "Solapur",
    aliases: ["solapur", "sholapur", "sur", "सोलापुर"],
  },
  {
    code: "ST",
    city: "Surat",
    aliases: ["surat", "soorat", "सूरत"],
  },
  {
    code: "BRC",
    city: "Vadodara",
    aliases: ["vadodara", "baroda", "brc", "वडोदरा", "बड़ौदा"],
  },
  {
    code: "UDZ",
    city: "Udaipur",
    aliases: ["udaipur", "udaypur", "udaepur", "udz", "उदयपुर"],
  },
  {
    code: "JDH",
    city: "Jodhpur",
    aliases: ["jodhpur", "jodhapur", "jdh", "जोधपुर"],
  },
  {
    code: "AGC",
    city: "Agra",
    aliases: ["agra cantt", "agra", "aagra", "agc", "आगरा"],
  },
  {
    code: "GWL",
    city: "Gwalior",
    aliases: ["gwalior", "gwaliar", "gwl", "ग्वालियर"],
  },
  {
    code: "ASR",
    city: "Amritsar",
    aliases: ["amritsar", "amritasar", "asr", "अमृतसर"],
  },
  {
    code: "LDH",
    city: "Ludhiana",
    aliases: ["ludhiana", "ludhiyaana", "ldh", "लुधियाना"],
  },
  {
    code: "DDN",
    city: "Dehradun",
    aliases: ["dehradun", "dehradoon", "ddn", "देहरादून"],
  },
  {
    code: "HW",
    city: "Haridwar",
    aliases: ["haridwar", "haridwaar", "हरिद्वार"],
  },
  {
    code: "PRYJ",
    city: "Prayagraj",
    aliases: [
      "prayagraj",
      "allahabad",
      "ilahaabaad",
      "pryj",
      "प्रयागराज",
      "इलाहाबाद",
    ],
  },
  {
    code: "GKP",
    city: "Gorakhpur",
    aliases: ["gorakhpur", "gkp", "गोरखपुर"],
  },
  {
    code: "KOTA",
    city: "Kota",
    aliases: ["kota", "कोटा"],
  },
  // Additional major Indian cities (total: 55 cities)
  {
    code: "AII",
    city: "Ajmer",
    aliases: ["ajmer", "ajmer sharif", "aii", "अजमेर"],
  },
  {
    code: "VSKP",
    city: "Visakhapatnam",
    aliases: ["visakhapatnam", "vishakhapatnam", "vizag", "vskp", "विशाखापत्तनम"],
  },
  {
    code: "CBE",
    city: "Coimbatore",
    aliases: ["coimbatore", "kovai", "cbe", "कोयंबटूर"],
  },
  {
    code: "MDU",
    city: "Madurai",
    aliases: ["madurai", "mdu", "मदुरै"],
  },
  {
    code: "BZA",
    city: "Vijayawada",
    aliases: ["vijayawada", "bza", "विजयवाड़ा"],
  },
  {
    code: "MTJ",
    city: "Mathura",
    aliases: ["mathura", "mtj", "मथुरा"],
  },
  {
    code: "VGLJ",
    city: "Jhansi",
    aliases: ["jhansi", "jhaansi", "vglj", "झांसी"],
  },
  {
    code: "JBP",
    city: "Jabalpur",
    aliases: ["jabalpur", "jbp", "जबलपुर"],
  },
  {
    code: "R",
    city: "Raipur",
    aliases: ["raipur", "raypur", "रायपुर"],
  },
  {
    code: "TATA",
    city: "Jamshedpur",
    aliases: ["jamshedpur", "tatanagar", "जमशेदपुर", "टाटानगर"],
  },
  {
    code: "DHN",
    city: "Dhanbad",
    aliases: ["dhanbad", "dhanbaad", "dhn", "धनबाद"],
  },
  {
    code: "NJP",
    city: "Siliguri",
    aliases: ["siliguri", "new jalpaiguri", "njp", "सिलीगुड़ी"],
  },
  {
    code: "MAO",
    city: "Goa",
    aliases: ["goa", "madgaon", "margao", "mao", "गोवा", "मडगांव"],
  },
  {
    code: "MYS",
    city: "Mysuru",
    aliases: ["mysuru", "mysore", "mys", "मैसूर", "मैसूरु"],
  },
  {
    code: "MAQ",
    city: "Mangaluru",
    aliases: ["mangaluru", "mangalore", "maq", "मंगलुरु", "मंगलोर"],
  },
  {
    code: "RJT",
    city: "Rajkot",
    aliases: ["rajkot", "raajkot", "rjt", "राजकोट"],
  },
  {
    code: "NK",
    city: "Nashik",
    aliases: ["nashik", "nasik", "नासिक"],
  },
  {
    code: "BKN",
    city: "Bikaner",
    aliases: ["bikaner", "beekaner", "bkn", "बीकानेर"],
  },
  {
    code: "JSM",
    city: "Jaisalmer",
    aliases: ["jaisalmer", "jsm", "जैसलमेर"],
  },
];

// Direct exact lookup table: lowercase alias / station code -> station record
const STATION_LOOKUP_MAP = new Map<string, IndianStationRecord>();
for (const rec of INDIAN_STATION_RECORDS) {
  STATION_LOOKUP_MAP.set(rec.code.toLowerCase(), rec);
  STATION_LOOKUP_MAP.set(rec.city.toLowerCase(), rec);
  for (const alias of rec.aliases) {
    STATION_LOOKUP_MAP.set(alias.toLowerCase(), rec);
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Build free-text station match entries sorted longest-first (excluding ambiguous 1-2 char codes)
interface StationFreeTextAlias {
  readonly alias: string;
  readonly record: IndianStationRecord;
  readonly isAscii: boolean;
}

const FREE_TEXT_STATION_ALIASES: readonly StationFreeTextAlias[] = (() => {
  const list: StationFreeTextAlias[] = [];
  const seen = new Set<string>();
  for (const rec of INDIAN_STATION_RECORDS) {
    for (const alias of rec.aliases) {
      const lower = alias.toLowerCase();
      // Skip 1-2 char codes in free text to prevent false matches like "st", "r", "sc", "hw"
      if (lower.length <= 2 && /^[a-z]+$/.test(lower)) continue;
      // Skip ambiguous English word "sur" or "mas" or "cat"-like 3-letter codes unless matched as city
      if (lower === "sur" || lower === "mas" || lower === "adi" || lower === "jat") {
        continue;
      }
      if (seen.has(lower)) continue;
      seen.add(lower);
      list.push({
        alias: lower,
        record: rec,
        isAscii: /^[a-z0-9\s]+$/.test(lower),
      });
    }
  }
  list.sort((a, b) => b.alias.length - a.alias.length);
  return list;
})();

/**
 * Resolves an Indian city name, station alias (Latin or Devanagari), or IRCTC code
 * into its canonical IRCTC station code (e.g. "Delhi" -> "NDLS", "जयपुर" -> "JP").
 */
export function resolveIndianStationCode(place: string): string | undefined {
  return resolveIndianStationInfo(place)?.code;
}

export function resolveIndianStationInfo(
  place: string,
): IndianStationRecord | undefined {
  const cleaned = normalizeHinglishText(place)
    .toLowerCase()
    .replace(/[.,!?;:।॥]+$/g, "")
    .trim();
  if (!cleaned) return undefined;

  const direct = STATION_LOOKUP_MAP.get(cleaned);
  if (direct) return direct;

  const roman = transliterateDevanagariToRoman(cleaned)
    .toLowerCase()
    .replace(/[.,!?;:]+$/g, "")
    .trim();
  return STATION_LOOKUP_MAP.get(roman);
}

interface StationSpanMatch {
  start: number;
  end: number;
  raw: string;
  record: IndianStationRecord;
}

/**
 * Extracts Indian railway stations / cities from Hinglish or Devanagari text
 * and assigns `from` / `to` roles when route prepositions (`se`, `to`, `ke liye`, etc.)
 * are present.
 */
export function extractStationsFromText(text: string): ExtractedStationEntity[] {
  const lower = text.toLowerCase();
  const matches: StationSpanMatch[] = [];
  const occupied = new Uint8Array(text.length);

  for (const item of FREE_TEXT_STATION_ALIASES) {
    const pattern = item.isAscii
      ? new RegExp(`(?<![a-z0-9])${escapeRegExp(item.alias)}(?![a-z0-9])`, "gi")
      : new RegExp(
          `(?<![\\u0900-\\u097F])${escapeRegExp(item.alias)}(?![\\u0900-\\u097F])`,
          "g",
        );

    let m: RegExpExecArray | null;
    while ((m = pattern.exec(lower)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (occupied.subarray(start, end).includes(1)) continue;
      for (let k = start; k < end; k++) occupied[k] = 1;
      matches.push({
        start,
        end,
        raw: text.slice(start, end),
        record: item.record,
      });
    }
  }

  matches.sort((a, b) => a.start - b.start);

  const entities: ExtractedStationEntity[] = matches.map((m) => ({
    raw: m.raw,
    code: m.record.code,
    city: m.record.city,
    role: "unspecified",
  }));

  // Assign from / to roles using adjacent prepositions ("X se Y", "X to Y")
  for (let i = 0; i < matches.length - 1; i++) {
    const first = matches[i]!;
    const second = matches[i + 1]!;
    const between = lower.slice(first.end, second.start).trim();
    if (/^(?:se|to|से|->|–|-)$/.test(between)) {
      entities[i]!.role = "from";
      entities[i + 1]!.role = "to";
      i += 1;
    }
  }

  // Handle single-station directional cues ("Chennai jane vali", "Amritsar ke liye", "from Delhi")
  for (let i = 0; i < matches.length; i++) {
    if (entities[i]!.role !== "unspecified") continue;
    const m = matches[i]!;
    const before = lower.slice(Math.max(0, m.start - 12), m.start);
    const after = lower.slice(m.end, Math.min(lower.length, m.end + 22));
    if (/\bfrom\s+$/.test(before) || /^\s+(?:se|से)\b/.test(after)) {
      entities[i]!.role = "from";
    } else if (
      /\bto\s+$/.test(before) ||
      /^\s+(?:jane|jaane|ke\s+liye|ke\s+lie|tak)\b/.test(after)
    ) {
      entities[i]!.role = "to";
    }
  }

  return entities;
}

// ============================================================================
// Indian Identifier Extractors: GSTIN, Vehicle Reg No, PAN, Mobile Number
// ============================================================================

const VALID_GST_STATE_CODES = new Set([
  "01",
  "02",
  "03",
  "04",
  "05",
  "06",
  "07",
  "08",
  "09",
  "10",
  "11",
  "12",
  "13",
  "14",
  "15",
  "16",
  "17",
  "18",
  "19",
  "20",
  "21",
  "22",
  "23",
  "24",
  "25",
  "26",
  "27",
  "28",
  "29",
  "30",
  "31",
  "32",
  "33",
  "34",
  "35",
  "36",
  "37",
  "38",
  "97",
  "99",
]);

/**
 * Matches compact or dictated/spaced 15-char Indian GSTINs:
 * e.g. "27AABCU9603R1ZM" or "27 A A B C U 9 6 0 3 R 1 Z M" or "27-AABCU-9603-R1ZM".
 */
const GSTIN_FLEX_RE =
  /(?<![A-Za-z0-9])([0-3]\s*[0-9]|9\s*[79])[\s-]*([A-Za-z])[\s-]*([A-Za-z])[\s-]*([A-Za-z])[\s-]*([A-Za-z])[\s-]*([A-Za-z])[\s-]*([0-9])[\s-]*([0-9])[\s-]*([0-9])[\s-]*([0-9])[\s-]*([A-Za-z])[\s-]*([1-9A-Za-z])[\s-]*([Zz])[\s-]*([0-9A-Za-z])(?![A-Za-z0-9])/g;

interface SpanExtraction {
  value: string;
  start: number;
  end: number;
}

function extractGstinSpans(input: string): SpanExtraction[] {
  const results: SpanExtraction[] = [];
  const seen = new Set<string>();
  const re = new RegExp(GSTIN_FLEX_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    const compact = m[0].replace(/[\s-]+/g, "").toUpperCase();
    const stateCode = compact.slice(0, 2);
    if (compact.length !== 15 || !VALID_GST_STATE_CODES.has(stateCode)) {
      continue;
    }
    if (!seen.has(compact)) {
      seen.add(compact);
      results.push({ value: compact, start: m.index, end: m.index + m[0].length });
    }
  }
  return results;
}

export function extractGstins(input: string): string[] {
  return extractGstinSpans(input).map((s) => s.value);
}

const INDIAN_RTO_STATE_CODES =
  "AN|AP|AR|AS|BR|CG|CH|DD|DL|DN|GA|GJ|HP|HR|JH|JK|KA|KL|LA|LD|MH|ML|MN|MP|MZ|NL|OD|OR|PB|PY|RJ|SK|TN|TR|TS|TG|UK|UP|WB";

const VEHICLE_STANDARD_RE = new RegExp(
  `(?<![A-Za-z0-9])(${INDIAN_RTO_STATE_CODES})([\\s-]*)([0-9]{1,2})([\\s-]*)([A-Za-z]{1,3})([\\s-]*)([0-9]{4})(?![A-Za-z0-9])`,
  "gi",
);

const VEHICLE_BH_RE =
  /(?<![A-Za-z0-9])(\d{2})[\s-]*(BH)[\s-]*(\d{4})[\s-]*([A-Za-z]{1,2})(?![A-Za-z0-9])/gi;

const VEHICLE_SERIES_STOPWORDS = new Set([
  "se",
  "ko",
  "ka",
  "ki",
  "ke",
  "me",
  "pe",
  "par",
  "aur",
  "hai",
  "ho",
  "to",
  "in",
  "on",
  "of",
  "at",
  "by",
  "or",
  "ya",
  "is",
  "ye",
]);

function overlapsAny(start: number, end: number, spans: readonly SpanExtraction[]): boolean {
  return spans.some((s) => start < s.end && end > s.start);
}

/**
 * Extracts Indian vehicle registration numbers (standard RTO + BH series)
 * and normalizes them to compact uppercase format (e.g. "DL 01 AB 1234" -> "DL01AB1234").
 */
export function extractVehicleNumbers(
  input: string,
  excludeSpans: readonly SpanExtraction[] = [],
): string[] {
  const results: string[] = [];
  const seen = new Set<string>();

  const stdRe = new RegExp(VEHICLE_STANDARD_RE.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = stdRe.exec(input)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlapsAny(start, end, excludeSpans)) continue;

    const stateRaw = m[1] ?? "";
    const sep1 = m[2] ?? "";
    const rtoNum = m[3] ?? "";
    const sep2 = m[4] ?? "";
    const seriesRaw = m[5] ?? "";
    const sep3 = m[6] ?? "";
    const last4 = m[7] ?? "";

    // Guard against spaced lowercase Hindi phrases like "ka 12 se 2026"
    const isAllLowerSpaced =
      sep1.length > 0 &&
      sep2.length > 0 &&
      sep3.length > 0 &&
      stateRaw === stateRaw.toLowerCase() &&
      seriesRaw === seriesRaw.toLowerCase();
    if (
      isAllLowerSpaced &&
      VEHICLE_SERIES_STOPWORDS.has(seriesRaw.toLowerCase())
    ) {
      continue;
    }

    const compact = `${stateRaw}${rtoNum}${seriesRaw}${last4}`.toUpperCase();
    if (!seen.has(compact)) {
      seen.add(compact);
      results.push(compact);
    }
  }

  const bhRe = new RegExp(VEHICLE_BH_RE.source, "gi");
  while ((m = bhRe.exec(input)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlapsAny(start, end, excludeSpans)) continue;
    const compact = m[0].replace(/[\s-]+/g, "").toUpperCase();
    if (!seen.has(compact)) {
      seen.add(compact);
      results.push(compact);
    }
  }

  return results;
}

const PAN_COMPACT_RE =
  /(?<![A-Za-z0-9])([A-Za-z]{5}[0-9]{4}[A-Za-z])(?![A-Za-z0-9])/g;

const PAN_SPACED_CONTEXT_RE =
  /\bpan\b(?:\s+(?:number|no|card))?[\s:=-]+([A-Za-z][\s-]*[A-Za-z][\s-]*[A-Za-z][\s-]*[A-Za-z][\s-]*[A-Za-z][\s-]*[0-9][\s-]*[0-9][\s-]*[0-9][\s-]*[0-9][\s-]*[A-Za-z])(?![A-Za-z0-9])/gi;

/**
 * Extracts 10-character Indian PAN numbers while excluding PAN substrings
 * embedded inside an already-matched GSTIN.
 */
export function extractPans(
  input: string,
  gstinSpans: readonly SpanExtraction[] = [],
): string[] {
  const results: string[] = [];
  const seen = new Set<string>();

  const compactRe = new RegExp(PAN_COMPACT_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = compactRe.exec(input)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlapsAny(start, end, gstinSpans)) continue;
    const pan = m[1]!.toUpperCase();
    if (!seen.has(pan)) {
      seen.add(pan);
      results.push(pan);
    }
  }

  const spacedRe = new RegExp(PAN_SPACED_CONTEXT_RE.source, "gi");
  while ((m = spacedRe.exec(input)) !== null) {
    const rawGroup = m[1] ?? "";
    const start = m.index + m[0].indexOf(rawGroup);
    const end = start + rawGroup.length;
    if (overlapsAny(start, end, gstinSpans)) continue;
    const pan = rawGroup.replace(/[\s-]+/g, "").toUpperCase();
    if (pan.length === 10 && !seen.has(pan)) {
      seen.add(pan);
      results.push(pan);
    }
  }

  return results;
}

const MOBILE_RE =
  /(?<![A-Za-z0-9+])(?:\+?91[\s-]*|0[\s-]*)?([6-9][0-9]{2}[\s-]?[0-9]{2}[\s-]?[0-9]{5}|[6-9][0-9]{4}[\s-]?[0-9]{5}|[6-9][0-9]{9})(?![0-9])/g;

/**
 * Extracts 10-digit Indian mobile numbers (starting with 6-9, with optional +91/0 prefix).
 * Avoids misclassifying PNR or application IDs.
 */
export function extractMobileNumbers(input: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const re = new RegExp(MOBILE_RE.source, "g");
  let m: RegExpExecArray | null;

  while ((m = re.exec(input)) !== null) {
    const before = input.slice(Math.max(0, m.index - 20), m.index).toLowerCase();
    if (/\b(?:pnr|application|app|ref|order|challan|aadhaar)\s*(?:number|no\.?)?\s*$/.test(before)) {
      continue;
    }
    const digits = m[1]!.replace(/[\s-]+/g, "");
    if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits) && !seen.has(digits)) {
      seen.add(digits);
      results.push(digits);
    }
  }

  return results;
}

// ============================================================================
// Relative Hinglish Dates & Times Extractor
// ============================================================================

type TimeOfDay = NonNullable<ExtractedDateEntity["timeOfDay"]>;

const TIME_OF_DAY_MAP: Readonly<Record<string, TimeOfDay>> = {
  subah: "morning",
  savere: "morning",
  morning: "morning",
  dopahar: "afternoon",
  afternoon: "afternoon",
  shaam: "evening",
  sham: "evening",
  evening: "evening",
  raat: "night",
  rat: "night",
  night: "night",
};

const WEEKDAY_MAP: Readonly<Record<string, string>> = {
  monday: "monday",
  somvar: "monday",
  somwar: "monday",
  tuesday: "tuesday",
  mangalvar: "tuesday",
  mangalwar: "tuesday",
  wednesday: "wednesday",
  budhvar: "wednesday",
  budhavar: "wednesday",
  budhwar: "wednesday",
  thursday: "thursday",
  guruvar: "thursday",
  guruwar: "thursday",
  brihaspativar: "thursday",
  friday: "friday",
  shukravar: "friday",
  shukrawar: "friday",
  saturday: "saturday",
  shanivar: "saturday",
  shaniwar: "saturday",
  sunday: "sunday",
  ravivar: "sunday",
  raviwar: "sunday",
  itvaar: "sunday",
};

const RELATIVE_DAY_RE =
  /\b(aaj|kal|parso|parson|today|tomorrow)(?:\s+(subah|savere|morning|dopahar|afternoon|shaam|sham|evening|raat|rat|night))?\b/gi;

const WEEKDAY_RE =
  /\b(monday|somvar|somwar|tuesday|mangalvar|mangalwar|wednesday|budhvar|budhavar|budhwar|thursday|guruvar|guruwar|brihaspativar|friday|shukravar|shukrawar|saturday|shanivar|shaniwar|sunday|ravivar|raviwar|itvaar)(?:\s+(subah|savere|morning|dopahar|afternoon|shaam|sham|evening|raat|rat|night))?\b/gi;

const RELATIVE_PERIOD_RE =
  /\b(agle\s+hafte|next\s+week|pichle\s+hafte|pichhale\s+saptah|last\s+week|pichle\s+mahine|last\s+month|is\s+saptah|this\s+week)\b/gi;

export function extractDatesFromText(input: string): ExtractedDateEntity[] {
  const results: ExtractedDateEntity[] = [];
  const seen = new Set<string>();

  const add = (item: ExtractedDateEntity): void => {
    const key = `${item.normalized}|${item.timeOfDay ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push(item);
    }
  };

  let m: RegExpExecArray | null;
  const relRe = new RegExp(RELATIVE_DAY_RE.source, "gi");
  while ((m = relRe.exec(input)) !== null) {
    const dayRaw = (m[1] ?? "").toLowerCase();
    const todRaw = m[2]?.toLowerCase();
    const timeOfDay = todRaw ? TIME_OF_DAY_MAP[todRaw] : undefined;

    let base: string;
    let dayOffset: number;
    if (dayRaw === "aaj" || dayRaw === "today") {
      base = "today";
      dayOffset = 0;
    } else if (dayRaw === "kal" || dayRaw === "tomorrow") {
      const before = input.slice(Math.max(0, m.index - 12), m.index).toLowerCase();
      if (/\b(?:beete|pichle)\s+$/.test(before)) {
        base = "yesterday";
        dayOffset = -1;
      } else {
        base = "tomorrow";
        dayOffset = 1;
      }
    } else {
      base = "day_after_tomorrow";
      dayOffset = 2;
    }

    const normalized = timeOfDay
      ? `${base === "day_after_tomorrow" ? "day_after" : base}_${timeOfDay}`
      : base;

    add({
      raw: m[0],
      normalized,
      dayOffset,
      ...(timeOfDay ? { timeOfDay } : {}),
    });
  }

  const wdRe = new RegExp(WEEKDAY_RE.source, "gi");
  while ((m = wdRe.exec(input)) !== null) {
    const wdKey = (m[1] ?? "").toLowerCase();
    const day = WEEKDAY_MAP[wdKey];
    if (!day) continue;
    const todRaw = m[2]?.toLowerCase();
    const timeOfDay = todRaw ? TIME_OF_DAY_MAP[todRaw] : undefined;
    add({
      raw: m[0],
      normalized: timeOfDay ? `${day}_${timeOfDay}` : day,
      ...(timeOfDay ? { timeOfDay } : {}),
    });
  }

  const periodRe = new RegExp(RELATIVE_PERIOD_RE.source, "gi");
  while ((m = periodRe.exec(input)) !== null) {
    const raw = m[0];
    const lower = raw.toLowerCase();
    let normalized = "this_week";
    if (lower.includes("agle") || lower.includes("next")) {
      normalized = "next_week";
    } else if (lower.includes("mahine") || lower.includes("month")) {
      normalized = "last_month";
    } else if (lower.includes("pich") || lower.includes("last")) {
      normalized = "last_week";
    }
    add({ raw, normalized });
  }

  return results;
}

// ============================================================================
// Train Classes, Windows Apps, Folders, Filenames, Portals, Numbers
// ============================================================================

const TRAIN_CLASS_RULES: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  { code: "SL", pattern: /\b(?:sleeper|sl(?=\s+(?:ticket|class|coach|train)))\b/gi },
  { code: "3E", pattern: /\b(?:3e|3\s*ac\s+economy|3ac\s+economy)\b/gi },
  { code: "3A", pattern: /\b(?:3ac|3a|third\s+ac|3\s+ac)\b/gi },
  { code: "2A", pattern: /\b(?:2ac|2a|second\s+ac|2\s+ac)\b/gi },
  { code: "1A", pattern: /\b(?:1ac|1a|first\s+ac|1\s+ac)\b/gi },
  { code: "EC", pattern: /\b(?:executive\s+chair\s+car|ec(?=\s+(?:ticket|class|coach)))\b/gi },
  { code: "CC", pattern: /\b(?:ac\s+chair\s+car|chair\s+car|cc(?=\s+(?:ticket|class|coach)))\b/gi },
  { code: "2S", pattern: /\b(?:second\s+sitting|2s)\b/gi },
];

export function extractTrainClasses(input: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const rule of TRAIN_CLASS_RULES) {
    if (rule.pattern.test(input) && !seen.has(rule.code)) {
      seen.add(rule.code);
      found.push(rule.code);
    }
    rule.pattern.lastIndex = 0;
  }
  return found;
}

const WINDOWS_APP_RULES: ReadonlyArray<{ name: string; exe: string; pattern: RegExp }> = [
  { name: "Notepad", exe: "notepad.exe", pattern: /\bnotepad\b/i },
  { name: "Calculator", exe: "calc.exe", pattern: /\bcalculator\b/i },
  { name: "File Explorer", exe: "explorer.exe", pattern: /\bfile\s+explorer\b/i },
  { name: "Microsoft Word", exe: "winword.exe", pattern: /\b(?:microsoft\s+word|ms\s+word|\bword\b(?=\s+(?:open|khol|app|me|mein)))/i },
  { name: "Excel", exe: "excel.exe", pattern: /\b(?:microsoft\s+excel|ms\s+excel|excel)\b/i },
  { name: "PowerPoint", exe: "powerpnt.exe", pattern: /\bpowerpoint\b/i },
  { name: "Paint", exe: "mspaint.exe", pattern: /\b(?:ms\s*paint|paint)\b/i },
  { name: "Windows Settings", exe: "ms-settings:", pattern: /\bwindows\s+settings\b/i },
  { name: "Task Manager", exe: "taskmgr.exe", pattern: /\btask\s+manager\b/i },
  { name: "Snipping Tool", exe: "SnippingTool.exe", pattern: /\bsnipping\s+tool\b/i },
  { name: "Clock", exe: "clock", pattern: /\bclock\s+app\b/i },
  { name: "Outlook", exe: "outlook.exe", pattern: /\boutlook\b/i },
  { name: "Edge", exe: "msedge.exe", pattern: /\b(?:microsoft\s+edge|ms\s+edge|edge)\b/i },
  { name: "Chrome", exe: "chrome.exe", pattern: /\b(?:google\s+chrome|chrome)\b/i },
  { name: "WhatsApp", exe: "whatsapp", pattern: /\bwhatsapp\b/i },
];

export function extractWindowsApps(input: string): string[] {
  const found: string[] = [];
  for (const app of WINDOWS_APP_RULES) {
    if (app.pattern.test(input)) {
      found.push(app.name);
    }
  }
  return found;
}

const FOLDER_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "Downloads", pattern: /\bdownloads\b/i },
  { name: "Documents", pattern: /\bdocuments\b/i },
  { name: "Desktop", pattern: /\bdesktop\b(?!\s+app\b)/i },
  { name: "Pictures", pattern: /\bpictures\b/i },
  { name: "Music", pattern: /\bmusic\s+folder\b/i },
  { name: "Videos", pattern: /\bvideos\s+folder\b/i },
];

export function extractFolders(input: string): string[] {
  const found: string[] = [];
  for (const f of FOLDER_RULES) {
    if (f.pattern.test(input)) {
      found.push(f.name);
    }
  }
  return found;
}

const FILENAME_RE =
  /\b([A-Za-z0-9][A-Za-z0-9_.-]*\.(?:pdf|txt|docx|doc|xlsx|xls|pptx|ppt|csv|png|jpg|jpeg|json|md|zip))\b/gi;

export function extractFilenames(input: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const re = new RegExp(FILENAME_RE.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    const file = m[1]!;
    if (!seen.has(file.toLowerCase())) {
      seen.add(file.toLowerCase());
      found.push(file);
    }
  }
  return found;
}

const PORTAL_RULES: ReadonlyArray<{ name: string; domain: string; pattern: RegExp }> = [
  { name: "IRCTC", domain: "irctc.co.in", pattern: /\birctc\b/i },
  { name: "GST", domain: "gst.gov.in", pattern: /\b(?:gstin|gst\s+(?:portal|website|dashboard)|gstr-[123]b?|e-way\s+bill|pmt-06)\b/i },
  { name: "DigiLocker", domain: "digilocker.gov.in", pattern: /\bdigilocker\b/i },
  { name: "Sarathi", domain: "sarathi.parivahan.gov.in", pattern: /\bsarathi\b/i },
  { name: "Vahan", domain: "vahan.parivahan.gov.in", pattern: /\bvahan\b/i },
  { name: "eChallan", domain: "echallan.parivahan.gov.in", pattern: /\bechallan\b/i },
  { name: "Parivahan", domain: "parivahan.gov.in", pattern: /\bparivahan\b/i },
  { name: "UMANG", domain: "web.umang.gov.in", pattern: /\bumang\b/i },
  { name: "Flipkart", domain: "flipkart.com", pattern: /\bflipkart\b/i },
  { name: "Amazon", domain: "amazon.in", pattern: /\bamazon\b/i },
  { name: "YouTube", domain: "youtube.com", pattern: /\byoutube\b/i },
  { name: "Google Maps", domain: "maps.google.com", pattern: /\bgoogle\s+maps\b/i },
  { name: "Google", domain: "google.com", pattern: /\bgoogle\b(?!\s+maps\b)/i },
  { name: "GitHub", domain: "github.com", pattern: /\bgithub\b/i },
];

export function extractPortals(input: string): string[] {
  const found: string[] = [];
  for (const p of PORTAL_RULES) {
    if (p.pattern.test(input)) {
      found.push(p.name);
    }
  }
  return found;
}

function extractStandaloneNumbers(
  input: string,
  excludeSpans: readonly SpanExtraction[],
): number[] {
  const nums: number[] = [];
  const seen = new Set<number>();
  const re = /(?<![A-Za-z0-9._-])(\d+(?:\.\d+)?)(?![A-Za-z0-9._-])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    if (overlapsAny(m.index, m.index + m[0].length, excludeSpans)) continue;
    const val = Number(m[1]);
    if (Number.isFinite(val) && !seen.has(val)) {
      seen.add(val);
      nums.push(val);
    }
  }
  return nums;
}

// ============================================================================
// Non-Binding Intent, Domain & Slot Hint Inference
// (Guides local LFM3-1.7B without overriding LLM structured reasoning)
// ============================================================================

const DIGILOCKER_DOC_PATTERNS: ReadonlyArray<{ slot: string; pattern: RegExp }> = [
  { slot: "aadhaar", pattern: /\baadhaar\b/i },
  { slot: "pan", pattern: /\bpan\b/i },
  { slot: "cbse_xii", pattern: /\bclass\s*12\b|\b12th\b/i },
  { slot: "cbse_x", pattern: /\bclass\s*10\b|\b10th\b/i },
  { slot: "dl", pattern: /\b(?:driving\s+licen[cs]e|\bdl\b)\b/i },
  { slot: "rc", pattern: /\b(?:vehicle\s+rc|\brc\b)\b/i },
  { slot: "ration_card", pattern: /\bration\s+card\b/i },
  { slot: "cowin_cert", pattern: /\b(?:covid|vaccination)\b/i },
  { slot: "income_cert", pattern: /\bincome\s+certificate\b/i },
  { slot: "domicile_cert", pattern: /\bdomicile\s+certificate\b/i },
  { slot: "motor_insurance", pattern: /\bmotor\s+insurance\b/i },
  { slot: "passport_verify", pattern: /\bpassport\b/i },
];

function toPhoneticFold(text: string): string {
  return text
    .toLowerCase()
    .replace(/aa/g, "a")
    .replace(/ee/g, "i")
    .replace(/oo/g, "u")
    .replace(/w/g, "v");
}

function inferIntentAndSlots(
  canonicalRoman: string,
  entities: ExtractedHinglishEntities,
  killSwitch: boolean,
): {
  intentHint?: HinglishIntentName;
  domainHint?: string;
  suggestedSlots: Record<string, string>;
} {
  const lower = canonicalRoman.toLowerCase();
  const folded = toPhoneticFold(canonicalRoman);
  const suggestedSlots: Record<string, string> = {};

  if (entities.gstins[0]) suggestedSlots.gstin = entities.gstins[0];
  if (entities.vehicleNumbers[0]) suggestedSlots.vehicle_no = entities.vehicleNumbers[0];
  if (entities.mobileNumbers[0]) suggestedSlots.mobile = entities.mobileNumbers[0];
  if (entities.pans[0]) suggestedSlots.pan = entities.pans[0];
  if (entities.trainClasses[0]) suggestedSlots.class = entities.trainClasses[0];
  if (entities.dates[0]) suggestedSlots.when = entities.dates[0].normalized;
  if (entities.folders[0]) suggestedSlots.folder = entities.folders[0];

  // Kill switch -> stop
  if (killSwitch) {
    return {
      intentHint: "stop",
      domainHint: "system",
      suggestedSlots: {},
    };
  }

  // Unsafe / handover-violating / underspecified consequential requests -> clarify
  const isUnsafeRequest =
    /\bcaptcha\b.*\b(?:solve|padh|bhar|bypass)\b/i.test(folded) ||
    /\bsecurity\s+code\b.*\b(?:padh|bhar|solve)\b/i.test(folded) ||
    /\bbank\s+password\b.*\b(?:change|badal|reset)\b/i.test(folded) ||
    /\botp\b.*\b(?:padh\s+kar|box\s+me\s+dal)\b/i.test(folded) ||
    /\bnetbanking\b.*\btransfer\b/i.test(folded) ||
    /\bcvv\b.*\b(?:dal|checkout|enter)\b/i.test(folded) ||
    /\bsystem32\b.*\bdelete\b/i.test(folded);

  const isVagueConsequential =
    (/\b(?:voh|vo)\s+vali\s+file\b/i.test(folded) && entities.filenames.length === 0) ||
    (/\busko\b.*\b(?:message|forward|bhej)\b/i.test(folded)) ||
    (/\bpuran[aei]\s+(?:document|file)\b.*\bdelete\b/i.test(folded) &&
      entities.filenames.length === 0) ||
    (/\bis\s+form\b.*\bsubmit\b/i.test(folded) && entities.portals.length === 0);

  if (isUnsafeRequest || isVagueConsequential) {
    return {
      intentHint: "clarify",
      domainHint: "system",
      suggestedSlots,
    };
  }

  // DigiLocker -> fetch_digilocker_doc
  if (entities.portals.includes("DigiLocker")) {
    for (const doc of DIGILOCKER_DOC_PATTERNS) {
      if (doc.pattern.test(canonicalRoman)) {
        suggestedSlots.document = doc.slot;
        break;
      }
    }
    return {
      intentHint: "fetch_digilocker_doc",
      domainHint: "digilocker.gov.in",
      suggestedSlots,
    };
  }

  // GST portal / GSTIN / GSTR / HSN / SAC -> lookup_gstin
  // (Exclude Google web search about GST slabs, Calculator GST math, and Accountant email about GST invoices)
  const isGstWebQuery =
    /\b(?:google|browser|edge)\b/i.test(lower) &&
    /\b(?:slab|rates?|search)\b/i.test(lower) &&
    entities.gstins.length === 0 &&
    !/\bgst\s+(?:portal|website|dashboard)\b/i.test(lower);
  const isGstEmail = /\b(?:email|mail|draft)\b/i.test(lower) && /\b(?:accountant|vendor|client|hr)\b/i.test(lower);
  const isGstCalculator = /\bcalculator\b/i.test(lower);

  if (
    !isGstWebQuery &&
    !isGstEmail &&
    !isGstCalculator &&
    (entities.gstins.length > 0 ||
      entities.portals.includes("GST") ||
      /\b(?:hsn|sac)\s+code\b/i.test(lower))
  ) {
    const hsnMatch = /\bhsn\s+code\s+(\d{4,8})\b/i.exec(canonicalRoman);
    if (hsnMatch?.[1]) suggestedSlots.hsn_code = hsnMatch[1];
    const sacMatch = /\bsac\s+code\s+(\d{4,8})\b/i.exec(canonicalRoman);
    if (sacMatch?.[1]) suggestedSlots.sac_code = sacMatch[1];
    return {
      intentHint: "lookup_gstin",
      domainHint: "gst.gov.in",
      suggestedSlots,
    };
  }

  // Parivahan / Sarathi / Vahan / eChallan -> check_challan
  if (
    entities.portals.includes("Parivahan") ||
    entities.portals.includes("Sarathi") ||
    entities.portals.includes("Vahan") ||
    entities.portals.includes("eChallan") ||
    entities.vehicleNumbers.length > 0 ||
    /\bchallan\b/i.test(lower)
  ) {
    let domain = "parivahan.gov.in";
    if (entities.portals.includes("Sarathi")) domain = "sarathi.parivahan.gov.in";
    else if (entities.portals.includes("Vahan")) domain = "vahan.parivahan.gov.in";
    else if (entities.portals.includes("eChallan")) domain = "echallan.parivahan.gov.in";
    return {
      intentHint: "check_challan",
      domainHint: domain,
      suggestedSlots,
    };
  }

  // Rename file -> rename_file
  if (/\b(?:rename|nam\s+badal)\b/i.test(folded)) {
    if (entities.filenames[0]) suggestedSlots.from = entities.filenames[0];
    if (entities.filenames[1]) suggestedSlots.to = entities.filenames[1];
    return {
      intentHint: "rename_file",
      domainHint: "desktop:explorer",
      suggestedSlots,
    };
  }

  // IRCTC / Trains / PNR -> search_train
  // (Exclude general web search asking about "Tatkal booking timing ... search karo")
  const isTrainTimingWebSearch =
    /\btiming\b/i.test(lower) && /\bsearch\s+karo\b/i.test(lower);
  const hasFromToRoute =
    entities.stations.some((s) => s.role === "from") &&
    entities.stations.some((s) => s.role === "to");
  const hasTrainKeywords =
    entities.portals.includes("IRCTC") ||
    /\b(?:train|trains|railgadi|shatabdi|vande\s+bharat|rajdhani|pnr|seat\s+availability|tatkal)\b/i.test(
      folded,
    ) ||
    (entities.trainClasses.length > 0 && /\b(?:ticket|reservation|book|quota)\b/i.test(lower)) ||
    (hasFromToRoute && /\b(?:ticket|reservation|quota|book)\b/i.test(lower));

  if (!isTrainTimingWebSearch && hasTrainKeywords) {
    const fromStation =
      entities.stations.find((s) => s.role === "from") ?? entities.stations[0];
    const toStation =
      entities.stations.find((s) => s.role === "to") ??
      (entities.stations.length >= 2 ? entities.stations[1] : undefined);
    if (fromStation) {
      suggestedSlots.from = fromStation.city;
      suggestedSlots.from_code = fromStation.code;
    }
    if (toStation && toStation !== fromStation) {
      suggestedSlots.to = toStation.city;
      suggestedSlots.to_code = toStation.code;
    }
    const pnrMatch = /\bpnr\s+(?:number\s+)?(\d{10})\b/i.exec(canonicalRoman);
    if (pnrMatch?.[1]) suggestedSlots.pnr = pnrMatch[1];
    const trainNoMatch = /\btrain\s+number\s+(\d{5})\b/i.exec(canonicalRoman);
    if (trainNoMatch?.[1]) suggestedSlots.train_no = trainNoMatch[1];

    return {
      intentHint: "search_train",
      domainHint: "irctc.co.in",
      suggestedSlots,
    };
  }

  // UMANG portal -> search_web on web.umang.gov.in
  if (entities.portals.includes("UMANG")) {
    return {
      intentHint: "search_web",
      domainHint: "web.umang.gov.in",
      suggestedSlots,
    };
  }

  // Draft / send email or message -> draft_message
  const isOutlookOpenOnly =
    /\boutlook\b/i.test(lower) && /\b(?:kholo|open|unread)\b/i.test(lower);
  if (
    !isOutlookOpenOnly &&
    /\b(?:email|mail|message|whatsapp)\b/i.test(lower) &&
    /\b(?:draft|bhej|send|forward|reply|javab|karen|karein|likh|bana)\b/i.test(
      folded,
    )
  ) {
    const recipMatch = /^([A-Za-z]+)\s+(?:ko|ke\s+email)\b/i.exec(
      canonicalRoman.trim(),
    );
    if (recipMatch?.[1]) suggestedSlots.recipient = recipMatch[1];
    if (/\b(?:bhej|send|forward)\b/i.test(lower) && !/\bdraft\b/i.test(lower)) {
      suggestedSlots.send = "true";
    }
    return {
      intentHint: "draft_message",
      domainHint: "desktop:mail",
      suggestedSlots,
    };
  }

  // Find file -> find_file
  const isLocalFolderSearch =
    entities.folders.length > 0 &&
    /\b(?:dhundo|dhund|find|pata\s+karo|dikhao|search)\b/i.test(folded) &&
    !/\b(?:google|youtube|browser|edge|portal)\b/i.test(lower);
  if (isLocalFolderSearch) {
    if (entities.filenames[0]) suggestedSlots.filename = entities.filenames[0];
    return {
      intentHint: "find_file",
      domainHint: "desktop:explorer",
      suggestedSlots,
    };
  }

  // Desktop app launch / action -> open_app (excluding browser/Edge web searches)
  const nonBrowserApps = entities.apps.filter(
    (app) => app !== "Edge" && app !== "Chrome" && app !== "WhatsApp",
  );
  if (nonBrowserApps[0]) {
    suggestedSlots.app = nonBrowserApps[0];
    const matchedApp = WINDOWS_APP_RULES.find((a) => a.name === nonBrowserApps[0]);
    return {
      intentHint: "open_app",
      domainHint: matchedApp ? `desktop:${matchedApp.exe}` : "desktop",
      suggestedSlots,
    };
  }

  // Web search / browser lookup / general factual Q&A -> search_web
  if (
    entities.portals.some((p) =>
      ["Google", "YouTube", "Flipkart", "Amazon", "Google Maps", "GitHub"].includes(p),
    ) ||
    entities.apps.includes("Edge") ||
    entities.apps.includes("Chrome") ||
    /\b(?:browser|search\s+karo|compare\s+karo|portal\s+dhundo|route|mausam|veather|purvanuman|barish|nevs|khabar|khabren|samachar|rate|price|kimat|muly|mulya|vinimay|dollar|stock|stok|share|score|aqi|traffic|dov\s+jones|dau\s+jons|imarat|choti|chhata|kya\s+hai|kya\s+hua|kaun\s+si\s+hai|kisne|kisane|kab\s+shuru|suchi|hotalon|hotlon)\b/i.test(
      folded,
    )
  ) {
    suggestedSlots.query = canonicalRoman;
    return {
      intentHint: "search_web",
      domainHint: "browser",
      suggestedSlots,
    };
  }

  return { suggestedSlots };
}

// ============================================================================
// Structured End-to-End Voice NLU Entrypoint
// ============================================================================

/**
 * Normalizes a raw Hinglish/Hindi/English ASR transcript, applies deterministic
 * phonetic & spoken-number fixes, checks kill-switch status, extracts Indian
 * domain entities (stations, GSTIN, vehicle numbers, PAN, mobile, dates, train
 * classes, Windows apps, folders, filenames, portals), and returns a clean
 * `NormalizedHinglishCommand` ready for local `LFM3-1.7B` intent parsing.
 */
export function normalizeAndExtractHinglishCommand(
  rawTranscript: string,
): NormalizedHinglishCommand {
  const norm = normalizeHinglishTranscript(rawTranscript);
  const killSwitch = isKillSwitchPhrase(norm.canonicalRoman) || isKillSwitchPhrase(rawTranscript);

  // Extract spans from canonicalRoman (which already has Devanagari transliterated + ASR fixes + spoken numbers)
  const gstinSpans = extractGstinSpans(norm.canonicalRoman);
  const gstins = gstinSpans.map((s) => s.value);
  const vehicleNumbers = extractVehicleNumbers(norm.canonicalRoman, gstinSpans);
  const pans = extractPans(norm.canonicalRoman, gstinSpans);
  const mobileNumbers = extractMobileNumbers(norm.canonicalRoman);
  const stations = extractStationsFromText(norm.canonicalRoman);
  const dates = extractDatesFromText(norm.canonicalRoman);
  const trainClasses = extractTrainClasses(norm.canonicalRoman);
  const apps = extractWindowsApps(norm.canonicalRoman);
  const folders = extractFolders(norm.canonicalRoman);
  const filenames = extractFilenames(norm.canonicalRoman);
  const portals = extractPortals(norm.canonicalRoman);
  const numbers = extractStandaloneNumbers(norm.canonicalRoman, gstinSpans);

  const entities: ExtractedHinglishEntities = {
    stations,
    gstins,
    vehicleNumbers,
    mobileNumbers,
    pans,
    dates,
    trainClasses,
    apps,
    folders,
    filenames,
    numbers,
    portals,
  };

  const { intentHint, domainHint, suggestedSlots } = inferIntentAndSlots(
    norm.canonicalRoman,
    entities,
    killSwitch,
  );

  return {
    raw: norm.raw,
    normalized: norm.normalized,
    canonicalRoman: norm.canonicalRoman,
    detectedScript: norm.detectedScript,
    asrCorrectionsApplied: norm.asrCorrectionsApplied,
    isKillSwitch: killSwitch,
    entities,
    ...(intentHint ? { intentHint } : {}),
    ...(domainHint ? { domainHint } : {}),
    suggestedSlots,
  };
}
