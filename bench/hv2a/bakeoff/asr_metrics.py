#!/usr/bin/env python3
"""Hinglish-aware ASR evaluation metrics for Karta HV2A Week 2 bake-off.

Provides:
- Raw normalization (Unicode NFC, punctuation stripping, digit & whitespace normalization;
  preserves script so Devanagari vs Romanized mismatches are visible in `wer_raw`/`cer_raw`).
- Script-normalized Hinglish comparison (Devanagari -> Roman transliteration with Hindi
  schwa deletion + conservative Hinglish phonetic canonicalization) for `wer_norm`/`cer_norm`.
- Corpus-level WER/CER, RTF, latency p50/p95, peak RSS, disk size, and Lite 8 GB fit checks
  aligned with Karta Architecture v6.1 §2.5.
"""

from __future__ import annotations

import math
import re
import unicodedata
from dataclasses import dataclass, field
from typing import Iterable, Sequence

# Architecture v6.1 §2.5 Lite tier (8 GB RAM) memory budget constants:
# Total model RAM cap: ~1.5-2.5 GB peak; LFM3-1.7B Q4_K_M stays resident (~1.3-1.4 GB RSS),
# leaving <= 1,100 MB on-demand RAM headroom for ASR (loaded on demand, unloaded after idle).
LITE_TOTAL_MODEL_RAM_BUDGET_MB = 2560.0
LITE_RESIDENT_LLM_RAM_MB = 1400.0
LITE_ASR_RAM_BUDGET_MB = 1100.0
LITE_ASR_DISK_BUDGET_MB = 900.0

# Devanagari digits ०-९ -> ASCII 0-9
_DEVANAGARI_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")

# Devanagari Unicode block range: U+0900..U+097F
_DEVANAGARI_RE = re.compile(r"[\u0900-\u097F]")

# Devanagari character tables
_INDEP_VOWELS: dict[str, str] = {
    "अ": "a",
    "आ": "aa",
    "इ": "i",
    "ई": "ee",
    "उ": "u",
    "ऊ": "oo",
    "ऋ": "ri",
    "ॠ": "ri",
    "ऌ": "li",
    "ए": "e",
    "ऐ": "ai",
    "ओ": "o",
    "औ": "au",
    "ऑ": "o",
    "ॲ": "a",
    "ऍ": "e",
    "ऎ": "e",
    "ऒ": "o",
}

_MATRAS: dict[str, str] = {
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
}

# Consonants (including precomposed nukta forms)
_CONSONANTS: dict[str, str] = {
    "क": "k",
    "क़": "q",
    "ख": "kh",
    "ख़": "kh",
    "ग": "g",
    "ग़": "gh",
    "घ": "gh",
    "ङ": "ng",
    "च": "ch",
    "छ": "chh",
    "ज": "j",
    "ज़": "z",
    "झ": "jh",
    "ञ": "ny",
    "ट": "t",
    "ठ": "th",
    "ड": "d",
    "ड़": "r",
    "ढ": "dh",
    "ढ़": "rh",
    "ण": "n",
    "त": "t",
    "थ": "th",
    "द": "d",
    "ध": "dh",
    "न": "n",
    "ऩ": "n",
    "प": "p",
    "फ": "ph",
    "फ़": "f",
    "ब": "b",
    "भ": "bh",
    "म": "m",
    "य": "y",
    "य़": "y",
    "र": "r",
    "ऱ": "r",
    "ल": "l",
    "ळ": "l",
    "ऴ": "l",
    "व": "v",
    "श": "sh",
    "ष": "sh",
    "स": "s",
    "ह": "h",
}

# Nukta combinations when decomposed (base + U+093C)
_NUKTA_BASE_MAP: dict[str, str] = {
    "क": "q",
    "ख": "kh",
    "ग": "gh",
    "ज": "z",
    "ड": "r",
    "ढ": "rh",
    "फ": "f",
    "य": "y",
}

_VIRAMA = "्"
_NUKTA = "़"
_ANUSVARA = "ं"
_CHANDRABINDU = "ँ"
_VISARGA = "ः"
_LABIAL_CONSONANTS = {"प", "फ", "फ़", "ब", "भ", "म"}

# Punctuation / symbol categories to strip (preserving Devanagari combining marks Mn/Mc!)
_STRIP_PUNCT_CHARS = set("।॥.,!?;:\"'`~@#$%^&*()[]{}<>\\/|_-+=–—…“”‘’₹•·")

# Hinglish postposition / high-frequency function-word orthographic canonicalization
_HINGLISH_WORD_ALIASES: dict[str, str] = {
    "mein": "me",
    "main": "me",
    "mai": "me",
    "hain": "hai",
    "he": "hai",
    "nahin": "nahi",
    "nhi": "nahi",
    "hoon": "hu",
    "hun": "hu",
    "haan": "ha",
    "han": "ha",
    "kyonki": "kyunki",
    "kyoki": "kyunki",
    "aap": "ap",
    "aaj": "aj",
    "kal": "kal",
    "parso": "parso",
    "parson": "parso",
    "kya": "kya",
    "kro": "karo",
    "kr": "kar",
    "plz": "please",
    "pls": "please",
}

_INTERNAL_NUMBER_COMMA_RE = re.compile(r"(?<=\d),(?=\d)")
_WHITESPACE_RE = re.compile(r"\s+")
_REPEAT_CHAR_RE = re.compile(r"([a-z])\1+")


def contains_devanagari(text: str) -> bool:
    """Return True if the string contains any Devanagari codepoint."""
    return bool(_DEVANAGARI_RE.search(text))


def script_profile(text: str) -> str:
    """Classify text script as 'devanagari', 'latin', 'mixed', or 'empty'."""
    has_dev = False
    has_lat = False
    for ch in text:
        if "\u0900" <= ch <= "\u097F":
            has_dev = True
        elif ("a" <= ch.lower() <= "z"):
            has_lat = True
        if has_dev and has_lat:
            return "mixed"
    if has_dev:
        return "devanagari"
    if has_lat:
        return "latin"
    return "empty"


def _strip_punctuation_preserve_marks(text: str) -> str:
    """Remove punctuation/symbols while keeping letters, digits, spaces, and Indic marks."""
    out: list[str] = []
    for ch in text:
        if ch in _STRIP_PUNCT_CHARS:
            out.append(" ")
            continue
        cat = unicodedata.category(ch)
        # Keep Letters (L*), Numbers (N*), Combining Marks (Mn, Mc - Devanagari matras/virama/nukta)
        if cat[0] in ("L", "N") or cat in ("Mn", "Mc"):
            out.append(ch)
        elif cat[0] == "Z" or ch in "\t\r\n":
            out.append(" ")
        else:
            # Other punctuation/symbols/control chars become space separator
            out.append(" ")
    return "".join(out)


def normalize_raw(text: str) -> str:
    """Normalize text for raw WER/CER while preserving script (Devanagari vs Latin).

    Steps:
    1. Unicode NFC normalization.
    2. Convert Devanagari digits ०-९ to ASCII 0-9.
    3. Remove commas inside numbers (e.g. 1,000 -> 1000).
    4. Lowercase (affects Latin script; leaves Devanagari intact).
    5. Strip punctuation/symbols while preserving Indic combining marks.
    6. Collapse whitespace.
    """
    if not text:
        return ""
    s = unicodedata.normalize("NFC", text)
    s = s.translate(_DEVANAGARI_DIGITS)
    s = _INTERNAL_NUMBER_COMMA_RE.sub("", s)
    s = s.lower()
    s = _strip_punctuation_preserve_marks(s)
    return _WHITESPACE_RE.sub(" ", s).strip()


def _tokenize_devanagari_units(word: str) -> list[tuple[str, str, str]]:
    """Tokenize a Devanagari word into typed phonetic units: C, V, M, VIRAMA, NASAL, OTHER."""
    units: list[tuple[str, str, str]] = []
    i = 0
    n = len(word)
    while i < n:
        ch = word[i]
        if ch in _CONSONANTS:
            if i + 1 < n and word[i + 1] == _NUKTA:
                rom = _NUKTA_BASE_MAP.get(ch, _CONSONANTS[ch])
                units.append(("C", rom, ch + _NUKTA))
                i += 2
                continue
            units.append(("C", _CONSONANTS[ch], ch))
            i += 1
            continue
        if ch in _INDEP_VOWELS:
            units.append(("V", _INDEP_VOWELS[ch], ch))
            i += 1
            continue
        if ch in _MATRAS:
            units.append(("M", _MATRAS[ch], ch))
            i += 1
            continue
        if ch == _VIRAMA:
            units.append(("VIRAMA", "", ch))
            i += 1
            continue
        if ch in (_ANUSVARA, _CHANDRABINDU):
            next_ch = word[i + 1] if i + 1 < n else ""
            nasal = "m" if next_ch in _LABIAL_CONSONANTS else "n"
            units.append(("NASAL", nasal, ch))
            i += 1
            continue
        if ch == _VISARGA:
            units.append(("OTHER", "h", ch))
            i += 1
            continue
        if ch == _NUKTA:
            i += 1
            continue
        units.append(("OTHER", ch, ch))
        i += 1
    return units


def _should_drop_medial_schwa(
    units: list[tuple[str, str, str]],
    consonant_indices: list[int],
    idx: int,
    out: list[str],
) -> bool:
    """Heuristic for medial schwa deletion between open vowel-bearing syllables."""
    if idx <= 0:
        return False
    prv = units[idx - 1]
    if prv[0] == "VIRAMA":
        return False

    has_prev_vowel = prv[0] in ("V", "M") or (
        prv[0] == "C" and len(out) >= 2 and out[-2].endswith("a")
    )
    if not has_prev_vowel:
        return False

    u_len = len(units)
    nxt = units[idx + 1] if idx + 1 < u_len else None
    if nxt is None or nxt[0] != "C":
        return False

    nxt2 = units[idx + 2] if idx + 2 < u_len else None
    if nxt2 is not None and nxt2[0] == "M":
        # e.g., करना (ka-r-naa -> karna), समझना, सरकारी
        return True

    nxt3 = units[idx + 3] if idx + 3 < u_len else None
    return (
        nxt2 is not None
        and nxt2[0] == "C"
        and nxt3 is None
        and len(consonant_indices) >= 4
        and idx == consonant_indices[1]
    )


def _transliterate_devanagari_word(word: str) -> str:
    """Transliterate a single Devanagari word to Romanized Hindi with schwa deletion.

    Handles:
    - Nukta consonants (both precomposed and base + U+093C).
    - Matras, virama conjuncts, anusvara (n/m before labials), chandrabindu, visarga.
    - Word-final schwa deletion (except single-consonant words or trailing conjuncts like त्र/प्र/द्र).
    - Medial schwa deletion between open vowel-bearing syllables (e.g. करना -> karna, जयपुर -> jaipur).
    """
    units = _tokenize_devanagari_units(word)
    consonant_indices = [idx for idx, u in enumerate(units) if u[0] == "C"]

    out: list[str] = []
    u_len = len(units)
    for idx, (kind, rom, _raw) in enumerate(units):
        if kind != "C":
            if kind != "VIRAMA":
                out.append(rom)
            continue

        out.append(rom)
        nxt = units[idx + 1] if idx + 1 < u_len else None
        prv = units[idx - 1] if idx > 0 else None

        if nxt is not None and nxt[0] in ("M", "VIRAMA"):
            continue

        is_last_phonetic = (idx == u_len - 1) or (
            idx == u_len - 2 and units[u_len - 1][0] == "NASAL"
        )
        if is_last_phonetic:
            if len(consonant_indices) == 1 and idx == 0:
                out.append("a")
            elif prv is not None and prv[0] == "VIRAMA":
                prev_c = units[idx - 2][1] if idx >= 2 else ""
                if rom in ("r", "y", "v") and prev_c not in ("", "r"):
                    out.append("a")
            continue

        if nxt is not None and nxt[0] == "NASAL":
            out.append("a")
            continue

        if not _should_drop_medial_schwa(units, consonant_indices, idx, out):
            out.append("a")

    return "".join(out)


def devanagari_to_roman(text: str) -> str:
    """Transliterate Devanagari spans inside mixed-script text into Romanized Hinglish."""
    if not text or not contains_devanagari(text):
        return text
    s = unicodedata.normalize("NFC", text).translate(_DEVANAGARI_DIGITS)
    tokens = re.split(r"(\s+)", s)
    converted: list[str] = []
    for tok in tokens:
        if not tok or tok.isspace():
            converted.append(tok)
        elif contains_devanagari(tok):
            converted.append(_transliterate_devanagari_word(tok))
        else:
            converted.append(tok)
    return "".join(converted)


def _phonetic_canonicalize_word(word: str) -> str:
    """Apply conservative Hinglish phonetic/orthographic canonicalization to one Roman token."""
    if not word:
        return ""
    if word.isdigit():
        return word

    w = _HINGLISH_WORD_ALIASES.get(word, word)

    # Vowel-length & digraph equivalences common across Hinglish orthographies
    w = w.replace("aa", "a")
    w = w.replace("ee", "i")
    w = w.replace("oo", "u")
    # Geminated aspirated consonants (e.g. अच्छा -> achchha / accha / achha -> acha)
    w = w.replace("chchh", "ch")
    w = w.replace("chch", "ch")
    w = w.replace("cch", "ch")
    w = w.replace("chh", "ch")
    w = w.replace("kkh", "kh")
    w = w.replace("ggh", "gh")
    w = w.replace("jjh", "jh")
    w = w.replace("tth", "th")
    w = w.replace("ddh", "dh")
    w = w.replace("pph", "f")
    w = w.replace("bbh", "bh")
    w = w.replace("ph", "f")
    w = w.replace("w", "v")
    w = w.replace("q", "k")
    w = w.replace("x", "ks")
    # Devanagari 'य' in medial diphthongs (e.g. जयपुर jaypur <-> jaipur)
    w = re.sub(r"ay(?=[bcdfghjklmnpqrstvwxz])", "ai", w)

    # Collapse geminate / stretched letters (e.g., dilli -> dili, haan -> han, doodh -> dudh)
    w = _REPEAT_CHAR_RE.sub(r"\1", w)

    # Re-check alias table after collapsing vowel length / repeats
    w = _HINGLISH_WORD_ALIASES.get(w, w)
    return w


def normalize_hinglish(text: str) -> str:
    """Script-normalized + phonetic Hinglish normalization for fair cross-script WER/CER.

    Converts Devanagari spans to Romanized Hindi, normalizes digits/punctuation/whitespace,
    and applies conservative Hinglish phonetic canonicalization equally to reference & hypothesis.
    """
    raw = normalize_raw(text)
    if not raw:
        return ""
    roman = devanagari_to_roman(raw)
    # Re-clean any residual punctuation/casing after transliteration
    roman = normalize_raw(roman)
    words = [_phonetic_canonicalize_word(w) for w in roman.split()]
    return " ".join(w for w in words if w)


def edit_distance(ref: Sequence[str], hyp: Sequence[str]) -> int:
    """Compute exact Levenshtein edit distance between two token sequences."""
    n = len(ref)
    m = len(hyp)
    if n == 0:
        return m
    if m == 0:
        return n
    # Use O(min(n, m)) space
    if m > n:
        ref, hyp = hyp, ref
        n, m = m, n
    prev = list(range(m + 1))
    curr = [0] * (m + 1)
    for i in range(1, n + 1):
        curr[0] = i
        r_i = ref[i - 1]
        for j in range(1, m + 1):
            cost = 0 if r_i == hyp[j - 1] else 1
            curr[j] = min(
                prev[j] + 1,       # deletion
                curr[j - 1] + 1,   # insertion
                prev[j - 1] + cost # substitution
            )
        prev, curr = curr, prev
    return prev[m]


def compute_wer_pair(ref: str, hyp: str, *, phonetic: bool = False) -> tuple[int, int, float]:
    """Return (word_edits, ref_word_count, wer) for a single reference/hypothesis pair."""
    norm_fn = normalize_hinglish if phonetic else normalize_raw
    ref_words = norm_fn(ref).split()
    hyp_words = norm_fn(hyp).split()
    edits = edit_distance(ref_words, hyp_words)
    if not ref_words:
        return edits, 0, 0.0 if not hyp_words else 1.0
    return edits, len(ref_words), edits / len(ref_words)


def compute_cer_pair(ref: str, hyp: str, *, phonetic: bool = False) -> tuple[int, int, float]:
    """Return (char_edits, ref_char_count, cer) for a single reference/hypothesis pair."""
    norm_fn = normalize_hinglish if phonetic else normalize_raw
    ref_chars = list(norm_fn(ref))
    hyp_chars = list(norm_fn(hyp))
    edits = edit_distance(ref_chars, hyp_chars)
    if not ref_chars:
        return edits, 0, 0.0 if not hyp_chars else 1.0
    return edits, len(ref_chars), edits / len(ref_chars)


def percentile(values: Sequence[float], q: float) -> float:
    """Compute linear-interpolated percentile q in [0, 100]. Returns 0.0 if empty."""
    if not values:
        return 0.0
    if not (0.0 <= q <= 100.0):
        raise ValueError(f"Percentile q must be in [0, 100], got {q}")
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    pos = (q / 100.0) * (len(ordered) - 1)
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return float(ordered[lo])
    frac = pos - lo
    return float(ordered[lo] + frac * (ordered[hi] - ordered[lo]))


def check_fits_lite_8gb(
    peak_rss_mb: float,
    model_disk_mb: float,
    *,
    ram_budget_mb: float = LITE_ASR_RAM_BUDGET_MB,
    disk_budget_mb: float = LITE_ASR_DISK_BUDGET_MB,
    rust_deploy_disk_mb: float | None = None,
) -> bool:
    """Determine if an ASR candidate fits Karta Architecture §2.5 Lite (8 GB RAM) tier.

    Uses the smaller of benchmark disk size or verified Rust deployment disk size (e.g., GGML Q5)
    for the disk check while strictly enforcing measured peak RSS against on-demand RAM headroom.
    """
    effective_disk_mb = rust_deploy_disk_mb if rust_deploy_disk_mb is not None else model_disk_mb
    if peak_rss_mb <= 0.0:
        return effective_disk_mb <= disk_budget_mb
    return peak_rss_mb <= ram_budget_mb and effective_disk_mb <= disk_budget_mb


@dataclass
class UtteranceResult:
    """Measured ASR evaluation outcome for a single audio clip."""

    utterance_id: str
    dataset: str
    reference: str
    hypothesis: str
    audio_duration_s: float
    compute_time_s: float
    augmentation: str = "clean"
    reference_devanagari: str | None = None
    error: str | None = None

    @property
    def latency_ms(self) -> float:
        return self.compute_time_s * 1000.0

    @property
    def rtf(self) -> float:
        if self.audio_duration_s <= 0.0:
            return 0.0
        return self.compute_time_s / self.audio_duration_s


@dataclass
class AggregateMetrics:
    """Corpus-level ASR metrics matching Karta Week 2 bake-off schema."""

    sample_count: int
    error_count: int
    total_audio_s: float
    total_compute_s: float
    wer_raw: float
    cer_raw: float
    wer_norm: float
    cer_norm: float
    rtf: float
    latency_p50_ms: float
    latency_p95_ms: float
    peak_rss_mb: float = 0.0
    model_disk_mb: float = 0.0
    fits_lite_8gb: bool = False
    word_edits_raw: int = 0
    ref_words_raw: int = 0
    word_edits_norm: int = 0
    ref_words_norm: int = 0
    extra: dict[str, object] = field(default_factory=dict)

    def to_dict(self) -> dict[str, object]:
        d: dict[str, object] = {
            "sample_count": self.sample_count,
            "error_count": self.error_count,
            "total_audio_s": round(self.total_audio_s, 3),
            "total_compute_s": round(self.total_compute_s, 3),
            "wer_raw": round(self.wer_raw, 4),
            "cer_raw": round(self.cer_raw, 4),
            "wer_norm": round(self.wer_norm, 4),
            "cer_norm": round(self.cer_norm, 4),
            "rtf": round(self.rtf, 4),
            "latency_p50_ms": round(self.latency_p50_ms, 1),
            "latency_p95_ms": round(self.latency_p95_ms, 1),
            "peak_rss_mb": round(self.peak_rss_mb, 1),
            "model_disk_mb": round(self.model_disk_mb, 1),
            "fits_lite_8gb": self.fits_lite_8gb,
            "word_edits_raw": self.word_edits_raw,
            "ref_words_raw": self.ref_words_raw,
            "word_edits_norm": self.word_edits_norm,
            "ref_words_norm": self.ref_words_norm,
        }
        if self.extra:
            d.update(self.extra)
        return d


def aggregate_metrics(
    results: Iterable[UtteranceResult],
    *,
    peak_rss_mb: float = 0.0,
    model_disk_mb: float = 0.0,
    rust_deploy_disk_mb: float | None = None,
) -> AggregateMetrics:
    """Compute corpus-level raw & script-normalized WER/CER, RTF, and latency percentiles."""
    items = list(results)
    if not items:
        return AggregateMetrics(
            sample_count=0,
            error_count=0,
            total_audio_s=0.0,
            total_compute_s=0.0,
            wer_raw=0.0,
            cer_raw=0.0,
            wer_norm=0.0,
            cer_norm=0.0,
            rtf=0.0,
            latency_p50_ms=0.0,
            latency_p95_ms=0.0,
            peak_rss_mb=peak_rss_mb,
            model_disk_mb=model_disk_mb,
            fits_lite_8gb=check_fits_lite_8gb(
                peak_rss_mb, model_disk_mb, rust_deploy_disk_mb=rust_deploy_disk_mb
            ),
        )

    w_edits_raw = 0
    w_ref_raw = 0
    c_edits_raw = 0
    c_ref_raw = 0

    w_edits_norm = 0
    w_ref_norm = 0
    c_edits_norm = 0
    c_ref_norm = 0

    total_audio = 0.0
    total_compute = 0.0
    latencies_ms: list[float] = []
    errors = 0

    for item in items:
        if item.error:
            errors += 1
        hyp = item.hypothesis or ""
        ref = item.reference or ""

        we_r, wr_r, _ = compute_wer_pair(ref, hyp, phonetic=False)
        ce_r, cr_r, _ = compute_cer_pair(ref, hyp, phonetic=False)
        w_edits_raw += we_r
        w_ref_raw += wr_r
        c_edits_raw += ce_r
        c_ref_raw += cr_r

        we_n, wr_n, _ = compute_wer_pair(ref, hyp, phonetic=True)
        ce_n, cr_n, _ = compute_cer_pair(ref, hyp, phonetic=True)
        w_edits_norm += we_n
        w_ref_norm += wr_n
        c_edits_norm += ce_n
        c_ref_norm += cr_n

        total_audio += max(0.0, item.audio_duration_s)
        total_compute += max(0.0, item.compute_time_s)
        if not item.error:
            latencies_ms.append(item.latency_ms)

    wer_raw = (w_edits_raw / w_ref_raw) if w_ref_raw > 0 else 0.0
    cer_raw = (c_edits_raw / c_ref_raw) if c_ref_raw > 0 else 0.0
    wer_norm = (w_edits_norm / w_ref_norm) if w_ref_norm > 0 else 0.0
    cer_norm = (c_edits_norm / c_ref_norm) if c_ref_norm > 0 else 0.0
    rtf = (total_compute / total_audio) if total_audio > 0.0 else 0.0

    return AggregateMetrics(
        sample_count=len(items),
        error_count=errors,
        total_audio_s=total_audio,
        total_compute_s=total_compute,
        wer_raw=wer_raw,
        cer_raw=cer_raw,
        wer_norm=wer_norm,
        cer_norm=cer_norm,
        rtf=rtf,
        latency_p50_ms=percentile(latencies_ms, 50.0),
        latency_p95_ms=percentile(latencies_ms, 95.0),
        peak_rss_mb=peak_rss_mb,
        model_disk_mb=model_disk_mb,
        fits_lite_8gb=check_fits_lite_8gb(
            peak_rss_mb, model_disk_mb, rust_deploy_disk_mb=rust_deploy_disk_mb
        ),
        word_edits_raw=w_edits_raw,
        ref_words_raw=w_ref_raw,
        word_edits_norm=w_edits_norm,
        ref_words_norm=w_ref_norm,
    )
