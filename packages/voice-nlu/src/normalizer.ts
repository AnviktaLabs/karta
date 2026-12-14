import type { DetectedScript } from "@anvikta-labs/karta-shared";

// ============================================================================
// Devanagari Digit & Script Helpers
// ============================================================================

const DEVANAGARI_DIGIT_MAP: Readonly<Record<string, string>> = {
  "०": "0",
  "१": "1",
  "२": "2",
  "३": "3",
  "४": "4",
  "५": "5",
  "६": "6",
  "७": "7",
  "८": "8",
  "९": "9",
};

const DEVANAGARI_CHAR_RE = /[\u0900-\u097F]/;
const LATIN_CHAR_RE = /[A-Za-z]/;

export function containsDevanagari(input: string): boolean {
  return DEVANAGARI_CHAR_RE.test(input);
}

export function detectScript(input: string): DetectedScript {
  const hasDev = DEVANAGARI_CHAR_RE.test(input);
  const hasLat = LATIN_CHAR_RE.test(input);
  if (hasDev && hasLat) return "mixed";
  if (hasDev) return "devanagari";
  return "latin";
}

export function convertDevanagariDigits(input: string): string {
  return input.replace(/[०-९]/g, (ch) => DEVANAGARI_DIGIT_MAP[ch] ?? ch);
}

// ============================================================================
// Devanagari -> Roman Transliterator (with Hindi schwa deletion)
// Uses Hindi schwa deletion for consistent cross-script NLU
// ============================================================================

const INDEP_VOWELS: Readonly<Record<string, string>> = {
  अ: "a",
  आ: "aa",
  इ: "i",
  ई: "ee",
  उ: "u",
  ऊ: "oo",
  ऋ: "ri",
  ॠ: "ri",
  ऌ: "li",
  ए: "e",
  ऐ: "ai",
  ओ: "o",
  औ: "au",
  ऑ: "o",
  ॲ: "a",
  ऍ: "e",
  ऎ: "e",
  ऒ: "o",
};

const MATRAS: Readonly<Record<string, string>> = {
  "ा": "aa",
  "ि": "i",
  "ी": "ee",
  "ु": "u",
  "ू": "oo",
  "ृ": "ri",
  "ॄ": "ri",
  "े": "e",
  "ै": "ai",
  "ो": "o",
  "ौ": "au",
  "ॉ": "o",
  "ॅ": "e",
  "ॆ": "e",
  "ॊ": "o",
};

const CONSONANTS: Readonly<Record<string, string>> = {
  क: "k",
  क़: "q",
  ख: "kh",
  ख़: "kh",
  ग: "g",
  ग़: "gh",
  घ: "gh",
  ङ: "ng",
  च: "ch",
  छ: "chh",
  ज: "j",
  ज़: "z",
  झ: "jh",
  ञ: "ny",
  ट: "t",
  ठ: "th",
  ड: "d",
  ड़: "r",
  ढ: "dh",
  ढ़: "rh",
  ण: "n",
  त: "t",
  थ: "th",
  द: "d",
  ध: "dh",
  न: "n",
  ऩ: "n",
  प: "p",
  फ: "ph",
  फ़: "f",
  ब: "b",
  भ: "bh",
  म: "m",
  य: "y",
  य़: "y",
  र: "r",
  ऱ: "r",
  ल: "l",
  ळ: "l",
  ऴ: "l",
  व: "v",
  श: "sh",
  ष: "sh",
  स: "s",
  ह: "h",
};

const NUKTA_BASE_MAP: Readonly<Record<string, string>> = {
  क: "q",
  ख: "kh",
  ग: "gh",
  ज: "z",
  ड: "r",
  ढ: "rh",
  फ: "f",
  य: "y",
};

const VIRAMA = "्";
const NUKTA = "़";
const ANUSVARA = "ं";
const CHANDRABINDU = "ँ";
const VISARGA = "ः";
const LABIAL_CONSONANTS = new Set(["प", "फ", "फ़", "ब", "भ", "म"]);

/**
 * High-frequency Devanagari words whose conventional Hinglish spelling differs
 * slightly from purely mechanical schwa-deletion output.
 */
const DEVANAGARI_LEXICON_OVERRIDES: Readonly<Record<string, string>> = {
  "आईआरसीटीसी": "IRCTC",
  "जीएसटीआईएन": "GSTIN",
  "जीएसटी": "GST",
  "डिजीलॉकर": "DigiLocker",
  "डिजिलॉकर": "DigiLocker",
  "परिवहन": "Parivahan",
  "सारथी": "Sarathi",
  "सारथि": "Sarathi",
  "वाहन": "Vahan",
  "चालान": "challan",
  "उमंग": "UMANG",
  "आधार": "Aadhaar",
  "ईपीएफओ": "EPFO",
  "ओटीपी": "OTP",
  "यूपीआई": "UPI",
  "पीएनआर": "PNR",
  "कैप्चा": "CAPTCHA",
  "नोटपैड": "Notepad",
  "कैलकुलेटर": "Calculator",
  "एक्सेल": "Excel",
  "डाउनलोड्स": "Downloads",
  "डॉक्यूमेंट्स": "Documents",
  "डेस्कटॉप": "Desktop",
  "पिक्चर्स": "Pictures",
  "ईमेल": "email",
  "ट्रेन": "train",
  "ट्रेनें": "trains",
  "रेलगाड़ी": "railgadi",
  "रेलगाड़ी": "railgadi",
  "शताब्दी": "Shatabdi",
  "वंदे": "Vande",
  "स्लीपर": "sleeper",
  "मार्कशीट": "marksheet",
  "व्हाट्सएप": "WhatsApp",
  "व्हाट्सऐप": "WhatsApp",
  "फ्लिपकार्ट": "Flipkart",
  "अमेज़न": "Amazon",
  "अमेजन": "Amazon",
  "गूगल": "Google",
  "यूट्यूब": "YouTube",
  "कर्ता": "Karta",
  "दिल्ली": "Delhi",
  "मुंबई": "Mumbai",
  "बंबई": "Mumbai",
  "जयपुर": "Jaipur",
  "लखनऊ": "Lucknow",
  "बेंगलुरु": "Bengaluru",
  "बैंगलोर": "Bengaluru",
  "बंगलुरु": "Bengaluru",
  "चेन्नई": "Chennai",
  "कोलकाता": "Kolkata",
  "हावड़ा": "Howrah",
  "पटना": "Patna",
  "अहमदाबाद": "Ahmedabad",
  "वाराणसी": "Varanasi",
  "बनारस": "Varanasi",
  "पुणे": "Pune",
  "हैदराबाद": "Hyderabad",
  "भोपाल": "Bhopal",
  "चंडीगढ़": "Chandigarh",
  "कानपुर": "Kanpur",
  "इंदौर": "Indore",
  "अमृतसर": "Amritsar",
  "उदयपुर": "Udaipur",
  "जोधपुर": "Jodhpur",
  "प्रयागराज": "Prayagraj",
  "इलाहाबाद": "Prayagraj",
  "गोरखपुर": "Gorakhpur",
  "देहरादून": "Dehradun",
  "हरिद्वार": "Haridwar",
  "आगरा": "Agra",
  "ग्वालियर": "Gwalior",
  "नागपुर": "Nagpur",
  "सूरत": "Surat",
  "वडोदरा": "Vadodara",
  "रांची": "Ranchi",
  "गुवाहाटी": "Guwahati",
  "भुवनेश्वर": "Bhubaneswar",
  "कोटा": "Kota",
  "में": "me",
  "मैं": "main",
  "हैं": "hain",
  "है": "hai",
  "नहीं": "nahi",
  "हाँ": "haan",
  "हां": "haan",
  "हांजी": "haanji",
  "हाँजी": "haanji",
  "जी": "ji",
  "ठीक": "theek",
  "रुको": "ruko",
  "रुक": "ruk",
  "रोक": "rok",
  "बंद": "band",
  "करो": "karo",
  "कर": "kar",
  "करना": "karna",
  "करके": "karke",
  "मत": "mat",
  "कैंसल": "cancel",
  "स्टॉप": "stop",
  "अभी": "abhi",
  "तुरंत": "turant",
  "आज": "aaj",
  "कल": "kal",
  "परसों": "parso",
  "सुबह": "subah",
  "दोपहर": "dopahar",
  "शाम": "shaam",
  "रात": "raat",
  "और": "aur",
  "से": "se",
  "को": "ko",
  "का": "ka",
  "की": "ki",
  "के": "ke",
  "पर": "par",
  "खोलो": "kholo",
  "खोल": "khol",
  "देखो": "dekho",
  "दिखाओ": "dikhao",
  "ढूँढो": "dhundo",
  "ढूंढो": "dhundo",
  "ढूँढ": "dhund",
  "ढूंढ": "dhund",
  "निकालो": "nikalo",
  "भरो": "bharo",
  "भर": "bhar",
  "भेज": "bhej",
  "लिख": "likh",
  "बना": "bana",
  "रख": "rakh",
  "नाम": "naam",
  "बदल": "badal",
  "मेरा": "mera",
  "मेरी": "meri",
  "गाड़ी": "gaadi",
  "गाड़ी": "gaadi",
  "रुपये": "rupaye",
  "हज़ार": "hazaar",
  "हजार": "hazaar",
  "लाख": "lakh",
  "करोड़": "crore",
  "सौ": "sau",
  "एक": "ek",
  "दो": "do",
  "तीन": "teen",
  "चार": "chaar",
  "पाँच": "paanch",
  "पांच": "paanch",
  "छह": "chhah",
  "सात": "saat",
  "आठ": "aath",
  "नौ": "nau",
  "दस": "das",
  "ग्यारह": "gyarah",
  "बारह": "barah",
  "तेरह": "terah",
  "चौदह": "chaudah",
  "पंद्रह": "pandrah",
  "सोलह": "solah",
  "सत्रह": "satrah",
  "अठारह": "atharah",
  "उन्नीस": "unnees",
  "बीस": "bees",
  "पच्चीस": "pachees",
  "पचास": "pachas",
  "सोमवार": "somvar",
  "मंगलवार": "mangalvar",
  "बुधवार": "budhvar",
  "गुरुवार": "guruvar",
  "शुक्रवार": "shukravar",
  "शनिवार": "shanivar",
  "रविवार": "ravivar",
  "सप्ताह": "saptah",
  "हफ्ते": "hafte",
  "महीने": "mahine",
  "मौसम": "mausam",
  "खबर": "khabar",
  "समाचार": "samachar",
  "कार्ड": "card",
  "प्रमाण": "pramaan",
  "पत्र": "patra",
  "आय": "income",
  "निवास": "domicile",
  "राशन": "ration",
  "क्रेडिट": "credit",
  "डॉलर": "dollar",
  "शेयर": "share",
  "बाजार": "bajar",
};

type DevUnitKind = "C" | "V" | "M" | "VIRAMA" | "NASAL" | "OTHER";
interface DevUnit {
  kind: DevUnitKind;
  rom: string;
}

function transliterateDevanagariWord(word: string): string {
  const nfc = word.normalize("NFC");
  // Preserve leading/trailing punctuation attached to Devanagari tokens
  const match = /^([^\u0900-\u097F]*)(.*?)([^\u0900-\u097F]*)$/.exec(nfc);
  if (!match) return nfc;
  const prefix = match[1] ?? "";
  const core = match[2] ?? "";
  const suffix = match[3] ?? "";
  if (!core) return nfc;

  const override = DEVANAGARI_LEXICON_OVERRIDES[core];
  if (override) {
    return `${prefix}${override}${suffix}`;
  }

  const units: DevUnit[] = [];
  let i = 0;
  while (i < core.length) {
    const ch = core[i]!;
    if (ch in CONSONANTS) {
      if (i + 1 < core.length && core[i + 1] === NUKTA) {
        const rom = NUKTA_BASE_MAP[ch] ?? CONSONANTS[ch]!;
        units.push({ kind: "C", rom });
        i += 2;
        continue;
      }
      units.push({ kind: "C", rom: CONSONANTS[ch]! });
      i += 1;
      continue;
    }
    if (ch in INDEP_VOWELS) {
      units.push({ kind: "V", rom: INDEP_VOWELS[ch]! });
      i += 1;
      continue;
    }
    if (ch in MATRAS) {
      units.push({ kind: "M", rom: MATRAS[ch]! });
      i += 1;
      continue;
    }
    if (ch === VIRAMA) {
      units.push({ kind: "VIRAMA", rom: "" });
      i += 1;
      continue;
    }
    if (ch === ANUSVARA || ch === CHANDRABINDU) {
      const nextCh = i + 1 < core.length ? core[i + 1]! : "";
      const nasal = LABIAL_CONSONANTS.has(nextCh) ? "m" : "n";
      units.push({ kind: "NASAL", rom: nasal });
      i += 1;
      continue;
    }
    if (ch === VISARGA) {
      units.push({ kind: "OTHER", rom: "h" });
      i += 1;
      continue;
    }
    if (ch === NUKTA) {
      i += 1;
      continue;
    }
    if (ch === "।" || ch === "॥") {
      units.push({ kind: "OTHER", rom: "." });
      i += 1;
      continue;
    }
    units.push({ kind: "OTHER", rom: DEVANAGARI_DIGIT_MAP[ch] ?? ch });
    i += 1;
  }

  const consonantIndices: number[] = [];
  for (let idx = 0; idx < units.length; idx++) {
    if (units[idx]!.kind === "C") consonantIndices.push(idx);
  }

  const out: string[] = [];
  const uLen = units.length;
  for (let idx = 0; idx < uLen; idx++) {
    const unit = units[idx]!;
    if (unit.kind !== "C") {
      if (unit.kind !== "VIRAMA") out.push(unit.rom);
      continue;
    }

    out.push(unit.rom);
    const nxt = idx + 1 < uLen ? units[idx + 1] : undefined;
    const prv = idx > 0 ? units[idx - 1] : undefined;

    if (nxt && (nxt.kind === "M" || nxt.kind === "VIRAMA")) {
      continue;
    }

    const isLastPhonetic =
      idx === uLen - 1 ||
      (idx === uLen - 2 && units[uLen - 1]?.kind === "NASAL");

    if (isLastPhonetic) {
      if (consonantIndices.length === 1 && idx === 0) {
        out.push("a");
      } else if (prv?.kind === "VIRAMA") {
        const prevC = idx >= 2 ? (units[idx - 2]?.rom ?? "") : "";
        if (
          (unit.rom === "r" || unit.rom === "y" || unit.rom === "v") &&
          prevC !== "" &&
          prevC !== "r"
        ) {
          out.push("a");
        }
      }
      continue;
    }

    if (nxt?.kind === "NASAL") {
      out.push("a");
      continue;
    }

    const hasPrevVowel =
      prv !== undefined &&
      (prv.kind === "V" ||
        prv.kind === "M" ||
        (prv.kind === "C" &&
          out.length >= 2 &&
          (out[out.length - 2]?.endsWith("a") ?? false)));

    const nxt2 = idx + 2 < uLen ? units[idx + 2] : undefined;
    const nxt3 = idx + 3 < uLen ? units[idx + 3] : undefined;

    const shouldDropMedial =
      idx > 0 &&
      prv !== undefined &&
      prv.kind !== "VIRAMA" &&
      hasPrevVowel &&
      nxt?.kind === "C" &&
      (nxt2?.kind === "M" ||
        (nxt2?.kind === "C" &&
          !nxt3 &&
          consonantIndices.length >= 4 &&
          idx === consonantIndices[1]));

    if (!shouldDropMedial) {
      out.push("a");
    }
  }

  return `${prefix}${out.join("")}${suffix}`;
}

/**
 * Transliterates Devanagari spans inside Hindi or mixed Hinglish text into
 * clean Romanized Hinglish while preserving existing Latin words and digits.
 */
export function transliterateDevanagariToRoman(input: string): string {
  if (!input) return "";
  const nfc = convertDevanagariDigits(input.normalize("NFC")).replace(
    /[।॥]/g,
    ".",
  );
  if (!containsDevanagari(nfc)) return nfc;

  return nfc
    .split(/(\s+)/)
    .map((part) => {
      if (!part || /^\s+$/.test(part) || !containsDevanagari(part)) {
        return part;
      }
      return transliterateDevanagariWord(part);
    })
    .join("");
}

// ============================================================================
// Hindi Spoken Numbers -> Arabic Digits
// ============================================================================

const HINDI_SMALL_NUMBERS: Readonly<Record<string, number>> = {
  shunya: 0,
  zero: 0,
  ek: 1,
  aik: 1,
  do: 2,
  teen: 3,
  tin: 3,
  chaar: 4,
  char: 4,
  paanch: 5,
  panch: 5,
  chhah: 6,
  chhe: 6,
  cheh: 6,
  chha: 6,
  saat: 7,
  aath: 8,
  ath: 8,
  nau: 9,
  naw: 9,
  das: 10,
  gyarah: 11,
  gyaarah: 11,
  barah: 12,
  baarah: 12,
  terah: 13,
  chaudah: 14,
  chaudhah: 14,
  pandrah: 15,
  pandra: 15,
  solah: 16,
  satrah: 17,
  satarah: 17,
  atharah: 18,
  attharah: 18,
  unnees: 19,
  unnis: 19,
  bees: 20,
  bis: 20,
  pachees: 25,
  pachis: 25,
  pachchis: 25,
  tees: 30,
  chalis: 40,
  chaalis: 40,
  pachas: 50,
  pachaas: 50,
  saath: 60,
  sattar: 70,
  assi: 80,
  nabbe: 90,
};

const HINDI_MAGNITUDES: Readonly<Record<string, number>> = {
  sau: 100,
  sow: 100,
  hazaar: 1_000,
  hajar: 1_000,
  hazar: 1_000,
  hajaar: 1_000,
  lakh: 100_000,
  laakh: 100_000,
  lac: 100_000,
  crore: 10_000_000,
  karod: 10_000_000,
  karor: 10_000_000,
};

/**
 * Units that disambiguate ambiguous Hindi number words like "do" (2 vs verb "give")
 * or "ek" (1 vs indefinite article "a") or "tin"/"saath".
 */
const COUNTABLE_UNIT_FOLLOWERS = new Set([
  "baje",
  "din",
  "dino",
  "minute",
  "minutes",
  "min",
  "ghanta",
  "ghante",
  "rupaye",
  "rupee",
  "rupees",
  "rupe",
  "rs",
  "inr",
  "dollar",
  "dollars",
  "usd",
  "ticket",
  "tickets",
  "seat",
  "seats",
  "ac",
  "task",
  "tasks",
  "file",
  "files",
  "mahina",
  "mahine",
  "hafta",
  "hafte",
  "saal",
  "sal",
  "baar",
  "bar",
  "percent",
  "pratishat",
  "copy",
  "copies",
  "log",
  "logon",
  "gb",
  "mb",
  "tb",
  "kg",
  "km",
  "sitara",
  "star",
  "stars",
  "number",
]);

/** Words that are ambiguous in Hinglish when standing alone (verb/article/English clash). */
const AMBIGUOUS_STANDALONE_NUMBER_WORDS = new Set([
  "ek",
  "aik",
  "do",
  "tin",
  "saath",
  "zero",
]);

function isHindiNumberToken(lower: string): boolean {
  return lower in HINDI_SMALL_NUMBERS || lower in HINDI_MAGNITUDES;
}

/**
 * Parses a pure Hindi/Hinglish spoken number phrase (e.g. "do hazaar", "teen hazaar paanch sau",
 * "nau sau", "ek lakh", "bees") into its integer value.
 */
export function parseHindiSpokenNumber(phrase: string): number | undefined {
  const roman = transliterateDevanagariToRoman(phrase)
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .trim();
  if (!roman) return undefined;

  const tokens = roman.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return undefined;

  let total = 0;
  let current = 0;
  let matchedAny = false;

  for (const tok of tokens) {
    if (/^\d+$/.test(tok)) {
      current += Number.parseInt(tok, 10);
      matchedAny = true;
      continue;
    }
    const small = HINDI_SMALL_NUMBERS[tok];
    if (small !== undefined) {
      current += small;
      matchedAny = true;
      continue;
    }
    const mag = HINDI_MAGNITUDES[tok];
    if (mag !== undefined) {
      if (mag === 100) {
        current = (current === 0 ? 1 : current) * 100;
      } else {
        total += (current === 0 ? 1 : current) * mag;
        current = 0;
      }
      matchedAny = true;
      continue;
    }
    return undefined;
  }

  return matchedAny ? total + current : undefined;
}

export interface SpokenNumberNormalizationResult {
  text: string;
  parsedNumbers: number[];
  replacements: string[];
}

function shouldSkipStandaloneNumberToken(
  lone: string,
  prevLower: string,
  follower: string,
): boolean {
  if (lone in HINDI_MAGNITUDES) {
    // Standalone "sau" / "hazaar" / "lakh" without multiplier: convert only if followed by a unit
    return !COUNTABLE_UNIT_FOLLOWERS.has(follower);
  }
  if (!AMBIGUOUS_STANDALONE_NUMBER_WORDS.has(lone)) {
    return false;
  }
  // Guard "saath" ("ke saath" = "with") after possessive pronouns
  if (
    lone === "saath" &&
    (prevLower === "ke" ||
      prevLower === "mere" ||
      prevLower === "unke" ||
      prevLower === "hamare" ||
      prevLower === "uske")
  ) {
    return true;
  }
  return !COUNTABLE_UNIT_FOLLOWERS.has(follower);
}

/**
 * Replaces Hindi spoken numbers in a sentence with Arabic digits while avoiding
 * false positives on the Hinglish auxiliary verb "do" ("kar do", "bhej do", etc.)
 * and common non-numeric words ("saath" = "with").
 */
export function replaceHindiSpokenNumbers(
  input: string,
): SpokenNumberNormalizationResult {
  const words = input.split(/(\s+)/);
  // Extract word-token positions (skip whitespace entries)
  interface TokenRef {
    arrayIdx: number;
    raw: string;
    leadPunct: string;
    core: string;
    lower: string;
    trailPunct: string;
  }

  const tokens: TokenRef[] = [];
  for (let idx = 0; idx < words.length; idx++) {
    const raw = words[idx]!;
    if (!raw || /^\s+$/.test(raw)) continue;
    const m = /^([^A-Za-z0-9]*)([A-Za-z0-9]+)([^A-Za-z0-9]*)$/.exec(raw);
    if (!m) {
      tokens.push({
        arrayIdx: idx,
        raw,
        leadPunct: "",
        core: raw,
        lower: raw.toLowerCase(),
        trailPunct: "",
      });
      continue;
    }
    tokens.push({
      arrayIdx: idx,
      raw,
      leadPunct: m[1] ?? "",
      core: m[2] ?? raw,
      lower: (m[2] ?? raw).toLowerCase(),
      trailPunct: m[3] ?? "",
    });
  }

  const parsedNumbers: number[] = [];
  const replacements: string[] = [];
  const resultWords = [...words];

  let i = 0;
  while (i < tokens.length) {
    const startTok = tokens[i]!;
    const startIsDigit = /^\d+$/.test(startTok.lower);
    const startIsHindiNum = isHindiNumberToken(startTok.lower);

    if (!startIsHindiNum && !startIsDigit) {
      i += 1;
      continue;
    }

    // Gather maximal contiguous number sequence (e.g. "do hazaar paanch sau" or "25 hazaar")
    let end = i;
    let hasMagnitude = startTok.lower in HINDI_MAGNITUDES;
    let hasHindiWord = startIsHindiNum;

    while (end + 1 < tokens.length) {
      const curTok = tokens[end]!;
      // Stop sequence across strong punctuation
      if (curTok.trailPunct && /[,.;:!?]/.test(curTok.trailPunct)) break;
      const nextTok = tokens[end + 1]!;
      if (nextTok.leadPunct && /[,.;:!?]/.test(nextTok.leadPunct)) break;

      if (nextTok.lower in HINDI_MAGNITUDES) {
        hasMagnitude = true;
        hasHindiWord = true;
        end += 1;
        continue;
      }
      if (nextTok.lower in HINDI_SMALL_NUMBERS) {
        // Avoid merging two standalone small numbers like "ek do" unless after a magnitude ("ek sau do")
        if (hasMagnitude && !(curTok.lower in HINDI_SMALL_NUMBERS)) {
          hasHindiWord = true;
          end += 1;
          continue;
        }
        break;
      }
      break;
    }

    if (!hasHindiWord) {
      // Pure Arabic digits already (e.g., "25000")
      i = end + 1;
      continue;
    }

    const spanTokens = tokens.slice(i, end + 1);

    // Guard single ambiguous words ("do", "ek", "saath", "tin", "zero")
    if (
      spanTokens.length === 1 &&
      shouldSkipStandaloneNumberToken(
        startTok.lower,
        tokens[i - 1]?.lower ?? "",
        tokens[end + 1]?.lower ?? "",
      )
    ) {
      i += 1;
      continue;
    }

    const rawPhrase = spanTokens.map((t) => t.core).join(" ");
    const value = parseHindiSpokenNumber(rawPhrase);
    if (value !== undefined) {
      const firstRef = spanTokens[0]!;
      const lastRef = spanTokens[spanTokens.length - 1]!;
      resultWords[firstRef.arrayIdx] =
        `${firstRef.leadPunct}${String(value)}${lastRef.trailPunct}`;
      // Clear intervening tokens + whitespace between firstRef and lastRef
      for (let wIdx = firstRef.arrayIdx + 1; wIdx <= lastRef.arrayIdx; wIdx++) {
        resultWords[wIdx] = "";
      }
      parsedNumbers.push(value);
      replacements.push(`${rawPhrase}->${String(value)}`);
    }

    i = end + 1;
  }

  return {
    text: resultWords.join("").replace(/\s+/g, " ").trim(),
    parsedNumbers,
    replacements,
  };
}

// ============================================================================
// Deterministic ASR Phonetic & Domain Corrections
// ============================================================================

interface PhoneticRule {
  readonly label: string;
  readonly pattern: RegExp;
  readonly replacement: string;
}

/**
 * Ordered deterministic ASR phonetic corrections for Indian portals,
 * Windows apps/folders, train terms, and common whisper-hinglish-swift drifts.
 */
const ASR_PHONETIC_RULES: readonly PhoneticRule[] = [
  // Multi-word / spaced acronyms (run before single-word rules)
  {
    label: "IRCTC",
    pattern:
      /\b(?:i[\s.-]+r[\s.-]+c[\s.-]+t[\s.-]+c|ir[\s.-]+ctc|i\s+r\s+ctc|irctc|aai\s+aar\s+si\s+ti\s+si)\b/gi,
    replacement: "IRCTC",
  },
  {
    label: "GSTIN",
    pattern:
      /\b(?:g[\s.-]+s[\s.-]+t[\s.-]+i[\s.-]+n|gst[\s.-]+in|gstn|gstin)\b/gi,
    replacement: "GSTIN",
  },
  {
    label: "GSTR",
    pattern: /\b(?:g[\s.-]+s[\s.-]+t[\s.-]+r|gstr)\s*[-]?\s*(1|2b|3b)\b/gi,
    replacement: "GSTR-$1",
  },
  {
    label: "GST",
    pattern: /\b(?:g[\s.-]+s[\s.-]+t|gst)\b/gi,
    replacement: "GST",
  },
  {
    label: "DigiLocker",
    pattern:
      /\b(?:digi[\s.-]*locker|dg[\s.-]+locker|diji[\s.-]*locker|digiloker|deejilocker)\b/gi,
    replacement: "DigiLocker",
  },
  {
    label: "Parivahan",
    pattern:
      /\b(?:privahan|parivahan|parivahaan|parivaahan|parivhan|pareevahan)\b/gi,
    replacement: "Parivahan",
  },
  {
    label: "Sarathi",
    pattern: /\b(?:sarthi|saarthi|sarathi|saarathi)\b/gi,
    replacement: "Sarathi",
  },
  {
    label: "Vahan",
    pattern: /\b(?:vahaan|vaahan|vahan)\b/gi,
    replacement: "Vahan",
  },
  {
    label: "eChallan",
    pattern: /\b(?:e[\s.-]*chalan|e[\s.-]*chalaan|e[\s.-]*challan)\b/gi,
    replacement: "eChallan",
  },
  {
    label: "challan",
    pattern: /\b(?:chalan|chalaan|chaalan|challaan)\b/gi,
    replacement: "challan",
  },
  {
    label: "UMANG",
    pattern: /\b(?:umang|oomang|umangh|umung)\b/gi,
    replacement: "UMANG",
  },
  {
    label: "EPFO",
    pattern: /\b(?:e[\s.-]+p[\s.-]+f[\s.-]+o|epf[\s.-]+o|epfo)\b/gi,
    replacement: "EPFO",
  },
  {
    label: "FASTag",
    pattern: /\b(?:fast[\s.-]+tag|faastag|fastag)\b/gi,
    replacement: "FASTag",
  },
  {
    label: "Aadhaar",
    pattern: /\b(?:aadhar|aadhaar|adhar|adhaar|aadhaaar)\b/gi,
    replacement: "Aadhaar",
  },
  {
    label: "CBSE",
    pattern: /\b(?:c[\s.-]+b[\s.-]+s[\s.-]+e|cbse)\b/gi,
    replacement: "CBSE",
  },
  {
    label: "UPI",
    pattern: /\b(?:u[\s.-]+p[\s.-]+i|upi)\b/gi,
    replacement: "UPI",
  },
  {
    label: "OTP",
    pattern: /\b(?:o[\s.-]+t[\s.-]+p|otp)\b/gi,
    replacement: "OTP",
  },
  {
    label: "CAPTCHA",
    pattern: /\b(?:capcha|captchha|kaptcha|kapcha|captcha)\b/gi,
    replacement: "CAPTCHA",
  },
  {
    label: "PNR",
    pattern: /\b(?:p[\s.-]+n[\s.-]+r|pnr)\b/gi,
    replacement: "PNR",
  },
  {
    label: "PM-KISAN",
    pattern: /\b(?:p[\s.-]*m[\s.-]+kisan|pm[\s.-]+kisaan|pm-kisan)\b/gi,
    replacement: "PM-KISAN",
  },

  // Train names & classes
  {
    label: "Shatabdi",
    pattern: /\b(?:shataabdi|satabdi|shtaabdi|shatabdi)\b/gi,
    replacement: "Shatabdi",
  },
  {
    label: "Vande Bharat",
    pattern: /\b(?:vande\s+bhaarat|bande\s+bharat|vande\s+bharat)\b/gi,
    replacement: "Vande Bharat",
  },
  {
    label: "Rajdhani",
    pattern: /\b(?:raajdhaani|rajdhaani|rajdhani)\b/gi,
    replacement: "Rajdhani",
  },
  {
    label: "Tatkal",
    pattern: /\b(?:tatkaal|tatkal)\b/gi,
    replacement: "Tatkal",
  },
  {
    label: "sleeper",
    pattern: /\b(?:sliper|slieper|slipper(?=\s+(?:ticket|train|class|coach))|sleeper)\b/gi,
    replacement: "sleeper",
  },
  {
    label: "3AC",
    pattern: /\b(?:3\s*a[\s.]*c|three\s+a[\s.]*c|teen\s+a[\s.]*c|third\s+a[\s.]*c|3ac)\b/gi,
    replacement: "3AC",
  },
  {
    label: "2AC",
    pattern: /\b(?:2\s*a[\s.]*c|two\s+a[\s.]*c|do\s+a[\s.]*c|second\s+a[\s.]*c|2ac)\b/gi,
    replacement: "2AC",
  },
  {
    label: "1AC",
    pattern: /\b(?:1\s*a[\s.]*c|one\s+a[\s.]*c|ek\s+a[\s.]*c|first\s+a[\s.]*c|1ac)\b/gi,
    replacement: "1AC",
  },

  // Windows Apps, Folders & Platforms
  {
    label: "Notepad",
    pattern: /\b(?:note[\s.-]+pad|notpad|notepaid|notepad)\b/gi,
    replacement: "Notepad",
  },
  {
    label: "Calculator",
    pattern: /\b(?:calculater|kalkulator|kelkulator|calculetor|calculator)\b/gi,
    replacement: "Calculator",
  },
  {
    label: "File Explorer",
    pattern: /\b(?:file\s+explor(?:er)?|fileexplorer)\b/gi,
    replacement: "File Explorer",
  },
  {
    label: "Microsoft Word",
    pattern: /\b(?:microsoft\s+word|ms\s+word)\b/gi,
    replacement: "Microsoft Word",
  },
  {
    label: "Excel",
    pattern: /\b(?:eksel|exel|excell|excel)\b/gi,
    replacement: "Excel",
  },
  {
    label: "PowerPoint",
    pattern: /\b(?:power\s+point|powerpoint)\b/gi,
    replacement: "PowerPoint",
  },
  {
    label: "Task Manager",
    pattern: /\b(?:task\s+manager|taskmanager)\b/gi,
    replacement: "Task Manager",
  },
  {
    label: "Snipping Tool",
    pattern: /\b(?:sniping\s+tool|snipping\s+tool)\b/gi,
    replacement: "Snipping Tool",
  },
  {
    label: "Windows Settings",
    pattern: /\bwindows\s+settings\b/gi,
    replacement: "Windows Settings",
  },
  {
    label: "Downloads",
    pattern: /\b(?:download(?=\s+(?:folder|me|mein|se))|downloads)\b/gi,
    replacement: "Downloads",
  },
  {
    label: "Documents",
    pattern: /\b(?:document(?=\s+(?:folder|me|mein|se))|documents)\b/gi,
    replacement: "Documents",
  },
  {
    label: "Desktop",
    pattern: /\b(?:desk[\s.-]+top|desktop)\b/gi,
    replacement: "Desktop",
  },
  {
    label: "Pictures",
    pattern: /\b(?:picture(?=\s+(?:folder|me|mein|se))|pictures)\b/gi,
    replacement: "Pictures",
  },
  {
    label: "Flipkart",
    pattern: /\b(?:flip[\s.-]+cart|flipcart|flipkart)\b/gi,
    replacement: "Flipkart",
  },
  {
    label: "Amazon",
    pattern: /\b(?:amezon|amzon|amazan|amazon)\b/gi,
    replacement: "Amazon",
  },
  {
    label: "WhatsApp",
    pattern: /\b(?:whats[\s.-]+app|whatsap|watsapp|whatsapp)\b/gi,
    replacement: "WhatsApp",
  },
  {
    label: "YouTube",
    pattern: /\b(?:you[\s.-]+tube|youtub|youtube)\b/gi,
    replacement: "YouTube",
  },
  {
    label: "Google",
    pattern: /\b(?:goggle|gugal|googal|google)\b/gi,
    replacement: "Google",
  },
  {
    label: "email",
    pattern: /\b(?:e[\s.-]+mail|imail)\b/gi,
    replacement: "email",
  },

  // Common whisper-hinglish-swift city phonetic misspellings
  {
    label: "Bengaluru",
    pattern: /\b(?:baingaloo|baingalor|baingalooru|bangaluru|bengalooru|banglore)\b/gi,
    replacement: "Bengaluru",
  },
  {
    label: "Lucknow",
    pattern: /\b(?:lakhnau|lakhnow|lukhnow)\b/gi,
    replacement: "Lucknow",
  },
  {
    label: "Hyderabad",
    pattern: /\b(?:haiderabad|hydrabad|haidraabaad)\b/gi,
    replacement: "Hyderabad",
  },
  {
    label: "Ahmedabad",
    pattern: /\b(?:ahmadabad|ahmadabaad|ahemdabad)\b/gi,
    replacement: "Ahmedabad",
  },
  {
    label: "Varanasi",
    pattern: /\b(?:vaaraanasi|varaanasi)\b/gi,
    replacement: "Varanasi",
  },
  {
    label: "Amritsar",
    pattern: /\b(?:amritasar)\b/gi,
    replacement: "Amritsar",
  },
  {
    label: "Dow Jones",
    pattern: /\b(?:dau\s+jons|dow\s+jones)\b/gi,
    replacement: "Dow Jones",
  },
  {
    label: "marksheet",
    pattern: /\bmark\s+sheet\b/gi,
    replacement: "marksheet",
  },
];

/**
 * Normalizes spoken filename punctuation produced by ASR (e.g. "notes dot txt" -> "notes.txt",
 * "invoice underscore march dot pdf" -> "invoice_march.pdf").
 */
function normalizeSpokenFilenames(
  input: string,
  applied: string[],
): string {
  let out = input;

  // "foo underscore bar" -> "foo_bar" (repeat to catch multiple underscores)
  const underscoreRe = /\b([A-Za-z0-9_]+)\s+underscore\s+([A-Za-z0-9_]+)\b/gi;
  let prev: string;
  do {
    prev = out;
    out = out.replace(underscoreRe, (full, a: string, b: string) => {
      const rep = `${a}_${b}`;
      applied.push(`${full}->${rep}`);
      return rep;
    });
  } while (out !== prev);

  // "notes dot t x t" / "notes dot pdf" / "resume_2026 dot docx"
  const spokenExtRe =
    /\b([A-Za-z0-9_-]+)\s+dot\s+(pdf|p\s*d\s*f|txt|t\s*x\s*t|docx|doc\s*x|doc|xlsx|xls\s*x|xls|pptx|ppt\s*x|ppt|csv|png|jpg|jpeg|json|zip)\b/gi;
  out = out.replace(spokenExtRe, (full, stem: string, extRaw: string) => {
    const ext = extRaw.replace(/\s+/g, "").toLowerCase();
    const rep = `${stem}.${ext}`;
    applied.push(`${full}->${rep}`);
    return rep;
  });

  return out;
}

export interface AsrCorrectionResult {
  text: string;
  corrections: string[];
}

/**
 * Applies deterministic ASR phonetic corrections and spoken filename normalization.
 * Records every non-identity correction applied in `corrections`.
 */
export function applyAsrPhoneticCorrections(
  input: string,
): AsrCorrectionResult {
  let text = input;
  const corrections: string[] = [];

  text = normalizeSpokenFilenames(text, corrections);

  for (const rule of ASR_PHONETIC_RULES) {
    text = text.replace(rule.pattern, (...args: unknown[]) => {
      const full = String(args[0]);
      // Support $1 backreference (e.g. GSTR-$1)
      const replaced = rule.replacement.replace(/\$(\d+)/g, (_, idxStr: string) => {
        const capIdx = Number.parseInt(idxStr, 10);
        const cap = args[capIdx];
        return typeof cap === "string" ? cap.toUpperCase() : "";
      });
      if (full !== replaced) {
        corrections.push(`${full}->${replaced}`);
      }
      return replaced;
    });
  }

  return { text, corrections };
}

// ============================================================================
// Primary Public Normalizer Functions
// ============================================================================

/**
 * Backward-compatible Hinglish text normalizer:
 * - Unicode NFC normalization
 * - Devanagari digits `०-९` -> ASCII `0-9`
 * - Smart quotes -> straight ASCII quotes
 * - Whitespace collapsing & trim
 */
export function normalizeHinglishText(input: string): string {
  return convertDevanagariDigits(input.normalize("NFC"))
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

export interface FullHinglishNormalization {
  raw: string;
  normalized: string;
  canonicalRoman: string;
  detectedScript: DetectedScript;
  asrCorrectionsApplied: string[];
  spokenNumbersParsed: number[];
}

/**
 * Full voice-transcript normalization pipeline:
 * 1. Unicode NFC + Devanagari digits + quote/whitespace cleanup
 * 2. Script detection (`latin` | `devanagari` | `mixed`)
 * 3. Devanagari-to-Roman transliteration for `canonicalRoman`
 * 4. Hindi spoken number conversion (`do hazaar` -> `2000`, etc.)
 * 5. Deterministic ASR phonetic + portal/app/filename corrections
 */
export function normalizeHinglishTranscript(
  raw: string,
): FullHinglishNormalization {
  const detectedScript = detectScript(raw);
  const basic = normalizeHinglishText(raw);

  // Normalized keeps original script where possible, while fixing Devanagari digits + ASR typos
  const normAsr = applyAsrPhoneticCorrections(basic);
  const normNums = replaceHindiSpokenNumbers(normAsr.text);
  const normalized = normNums.text;

  // Canonical Roman transliterates any Devanagari spans first, then applies ASR & number rules
  const romanBase = transliterateDevanagariToRoman(basic)
    .replace(/\s+/g, " ")
    .trim();
  const romanAsr = applyAsrPhoneticCorrections(romanBase);
  const romanNums = replaceHindiSpokenNumbers(romanAsr.text);
  const canonicalRoman = romanNums.text;

  // Combine unique applied corrections (ASR fixes + spoken number conversions)
  const seen = new Set<string>();
  const asrCorrectionsApplied: string[] = [];
  for (const item of [
    ...romanAsr.corrections,
    ...normAsr.corrections,
    ...romanNums.replacements,
  ]) {
    if (!seen.has(item)) {
      seen.add(item);
      asrCorrectionsApplied.push(item);
    }
  }

  return {
    raw,
    normalized,
    canonicalRoman,
    detectedScript,
    asrCorrectionsApplied,
    spokenNumbersParsed: romanNums.parsedNumbers,
  };
}
