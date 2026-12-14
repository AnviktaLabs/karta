#!/usr/bin/env python3
"""Build and verify the frozen HV2A v0 benchmark release manifests.

Reads Karta's HV2A text intent manifest (`manifests/hv2a_text_intents_v0.jsonl`),
synthetic audio manifest (`manifests/hv2a_audio_manifest_v0.jsonl`), dataset catalog
(`manifests/datasets.json`), and locally generated WAV files (`audio/`), and emits:

  - `manifests/hv2a_v0_benchmark.jsonl` (25 stratified voice-to-action tasks)
  - `manifests/hv2a_v0_release.json`    (v0.1.0 CC-BY-4.0 release manifest + SHA-256)

No third-party audio or local WAV binaries are ever copied into tracked paths; only
relative paths, metadata, expected intents/slots/tiers, and SHA-256 checksums are
recorded in `manifests/`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import wave
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any

HV2A_VERSION = "0.1.0"
HV2A_SCHEMA_VERSION = "hv2a_v0_benchmark"
HV2A_RELEASE_SCHEMA_VERSION = "hv2a_v0_release"
HV2A_LICENSE = "CC-BY-4.0"
HV2A_CODE_LICENSE = "Apache-2.0"

REQUIRED_AUDIO_PROFILES = (
    "clean",
    "ambient_noise",
    "telegram_opus",
    "noisy_telegram",
)

REQUIRED_VOICES = (
    "hi-IN-SwaraNeural",
    "hi-IN-MadhurNeural",
    "en-IN-NeerjaNeural",
    "en-IN-PrabhatNeural",
    "en-IN-NeerjaExpressiveNeural",
)

REQUIRED_TARGET_CATEGORIES = (
    "browser",
    "desktop",
    "files",
    "portals_read",
    "portals_submit",
)

REQUIRED_PORTALS = (
    "irctc",
    "gst",
    "digilocker",
    "umang",
    "parivahan",
)

VALID_TASK_TYPES = ("recipe", "open_ended")
VALID_TIERS = ("T0", "T1", "T2", "T3")
VALID_HANDOVERS = (None, "otp", "captcha", "login", "payment")

# Regexes to guarantee zero real PII enters frozen manifests.
PII_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("aadhaar_12_digit", re.compile(r"\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b")),
    ("indian_mobile_10_digit", re.compile(r"(?<!\d)(?:\+91[\s-]?)?[6-9]\d{9}(?!\d)")),
    ("email_address", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
    # Standalone 10-char PAN (exclude 15-char synthetic GSTINs which embed a 10-char PAN segment).
    ("standalone_pan", re.compile(r"(?<![A-Z0-9])[A-Z]{5}[0-9]{4}[A-Z](?![A-Z0-9])")),
)


@dataclass(frozen=True)
class SelectionSpec:
    benchmark_id: str
    source_text_id: str
    voice: str
    audio_profile: str
    target_category: str
    portal: str | None = None
    expected_recipe_id: str | None = None


# Frozen, deterministic 25-item stratification:
# - 5 target categories x 5 items each = 25 items
# - 15 recipe + 10 open_ended (exact labels preserved from hv2a_text_intents_v0.jsonl)
# - 5 Indian neural voices x 5 items each = 25 items
# - 4 audio profiles: clean=7, ambient_noise=6, telegram_opus=6, noisy_telegram=6
# - All 5 Indian portals covered in BOTH portals_read (5/5) AND portals_submit (5/5)
FROZEN_SELECTION: tuple[SelectionSpec, ...] = (
    # --- browser (5 open_ended) ---
    SelectionSpec(
        benchmark_id="HV2A-01",
        source_text_id="hv2a-txt-0005",
        voice="hi-IN-SwaraNeural",
        audio_profile="clean",
        target_category="browser",
    ),
    SelectionSpec(
        benchmark_id="HV2A-02",
        source_text_id="hv2a-txt-0008",
        voice="hi-IN-MadhurNeural",
        audio_profile="ambient_noise",
        target_category="browser",
    ),
    SelectionSpec(
        benchmark_id="HV2A-03",
        source_text_id="hv2a-txt-0013",
        voice="en-IN-NeerjaNeural",
        audio_profile="telegram_opus",
        target_category="browser",
    ),
    SelectionSpec(
        benchmark_id="HV2A-04",
        source_text_id="hv2a-txt-0183",
        voice="en-IN-NeerjaExpressiveNeural",
        audio_profile="noisy_telegram",
        target_category="browser",
    ),
    SelectionSpec(
        benchmark_id="HV2A-05",
        source_text_id="hv2a-txt-0185",
        voice="en-IN-PrabhatNeural",
        audio_profile="clean",
        target_category="browser",
    ),
    # --- desktop (3 recipe + 2 open_ended) ---
    SelectionSpec(
        benchmark_id="HV2A-06",
        source_text_id="hv2a-txt-0133",
        voice="en-IN-NeerjaNeural",
        audio_profile="clean",
        target_category="desktop",
    ),
    SelectionSpec(
        benchmark_id="HV2A-07",
        source_text_id="hv2a-txt-0007",
        voice="hi-IN-SwaraNeural",
        audio_profile="ambient_noise",
        target_category="desktop",
    ),
    SelectionSpec(
        benchmark_id="HV2A-08",
        source_text_id="hv2a-txt-0134",
        voice="en-IN-PrabhatNeural",
        audio_profile="telegram_opus",
        target_category="desktop",
    ),
    SelectionSpec(
        benchmark_id="HV2A-09",
        source_text_id="hv2a-txt-0004",
        voice="hi-IN-MadhurNeural",
        audio_profile="noisy_telegram",
        target_category="desktop",
    ),
    SelectionSpec(
        benchmark_id="HV2A-10",
        source_text_id="hv2a-txt-0144",
        voice="en-IN-NeerjaExpressiveNeural",
        audio_profile="clean",
        target_category="desktop",
    ),
    # --- files (2 recipe + 3 open_ended) ---
    SelectionSpec(
        benchmark_id="HV2A-11",
        source_text_id="hv2a-txt-0161",
        voice="en-IN-PrabhatNeural",
        audio_profile="ambient_noise",
        target_category="files",
    ),
    SelectionSpec(
        benchmark_id="HV2A-12",
        source_text_id="hv2a-txt-0163",
        voice="en-IN-NeerjaNeural",
        audio_profile="telegram_opus",
        target_category="files",
    ),
    SelectionSpec(
        benchmark_id="HV2A-13",
        source_text_id="hv2a-txt-0164",
        voice="hi-IN-MadhurNeural",
        audio_profile="clean",
        target_category="files",
    ),
    SelectionSpec(
        benchmark_id="HV2A-14",
        source_text_id="hv2a-txt-0166",
        voice="en-IN-NeerjaNeural",
        audio_profile="noisy_telegram",
        target_category="files",
    ),
    SelectionSpec(
        benchmark_id="HV2A-15",
        source_text_id="hv2a-txt-0168",
        voice="en-IN-NeerjaExpressiveNeural",
        audio_profile="ambient_noise",
        target_category="files",
    ),
    # --- portals_read (5 recipe, 1 per Indian portal) ---
    SelectionSpec(
        benchmark_id="HV2A-16",
        source_text_id="hv2a-txt-0001",
        voice="hi-IN-SwaraNeural",
        audio_profile="clean",
        target_category="portals_read",
        portal="irctc",
        expected_recipe_id="portal_irctc_train_search",
    ),
    SelectionSpec(
        benchmark_id="HV2A-17",
        source_text_id="hv2a-txt-0055",
        voice="hi-IN-SwaraNeural",
        audio_profile="telegram_opus",
        target_category="portals_read",
        portal="gst",
        expected_recipe_id="portal_gst_gstin_lookup",
    ),
    SelectionSpec(
        benchmark_id="HV2A-18",
        source_text_id="hv2a-txt-0078",
        voice="hi-IN-MadhurNeural",
        audio_profile="noisy_telegram",
        target_category="portals_read",
        portal="digilocker",
        expected_recipe_id="portal_digilocker_list_docs",
    ),
    SelectionSpec(
        benchmark_id="HV2A-19",
        source_text_id="hv2a-txt-0116",
        voice="en-IN-PrabhatNeural",
        audio_profile="ambient_noise",
        target_category="portals_read",
        portal="umang",
        expected_recipe_id="portal_umang_epfo_status",
    ),
    SelectionSpec(
        benchmark_id="HV2A-20",
        source_text_id="hv2a-txt-0093",
        voice="en-IN-NeerjaExpressiveNeural",
        audio_profile="telegram_opus",
        target_category="portals_read",
        portal="parivahan",
        expected_recipe_id="portal_parivahan_echallan_lookup",
    ),
    # --- portals_submit (5 recipe, 1 per Indian portal) ---
    SelectionSpec(
        benchmark_id="HV2A-21",
        source_text_id="hv2a-txt-0043",
        voice="en-IN-NeerjaNeural",
        audio_profile="clean",
        target_category="portals_submit",
        portal="irctc",
        expected_recipe_id="portal_irctc_ticket_book",
    ),
    SelectionSpec(
        benchmark_id="HV2A-22",
        source_text_id="hv2a-txt-0065",
        voice="en-IN-PrabhatNeural",
        audio_profile="noisy_telegram",
        target_category="portals_submit",
        portal="gst",
        expected_recipe_id="portal_gst_gstr1_submit",
    ),
    SelectionSpec(
        benchmark_id="HV2A-23",
        source_text_id="hv2a-txt-0088",
        voice="hi-IN-MadhurNeural",
        audio_profile="ambient_noise",
        target_category="portals_submit",
        portal="digilocker",
        expected_recipe_id="portal_digilocker_pull_doc",
    ),
    SelectionSpec(
        benchmark_id="HV2A-24",
        source_text_id="hv2a-txt-0127",
        voice="hi-IN-SwaraNeural",
        audio_profile="noisy_telegram",
        target_category="portals_submit",
        portal="umang",
        expected_recipe_id="portal_umang_grievance_submit",
    ),
    SelectionSpec(
        benchmark_id="HV2A-25",
        source_text_id="hv2a-txt-0105",
        voice="en-IN-NeerjaExpressiveNeural",
        audio_profile="telegram_opus",
        target_category="portals_submit",
        portal="parivahan",
        expected_recipe_id="portal_parivahan_dl_renewal_submit",
    ),
)

REAL_HUMAN_SMOKE_REFERENCES: tuple[dict[str, Any], ...] = (
    {
        "smoke_id": "RC-01",
        "corpus_id": "mucs",
        "clip_id": "mucs2021_360746_4oLp3bc9OSJbDrwM_0018",
        "speaker_id": "360746",
        "upstream_license": "CC BY-SA 4.0",
        "action_kind": "sandbox_terminal",
        "redistributed_in_repo": False,
    },
    {
        "smoke_id": "RC-02",
        "corpus_id": "mucs",
        "clip_id": "mucs2021_478254_aVTioioyNUVPGF4t_0075",
        "speaker_id": "478254",
        "upstream_license": "CC BY-SA 4.0",
        "action_kind": "find_downloads_jar",
        "redistributed_in_repo": False,
    },
    {
        "smoke_id": "RC-03",
        "corpus_id": "mucs",
        "clip_id": "mucs2021_957491_4xyIm2P6Xzlin341_0128",
        "speaker_id": "957491",
        "upstream_license": "CC BY-SA 4.0",
        "action_kind": "desktop_type_subject",
        "redistributed_in_repo": False,
    },
    {
        "smoke_id": "RC-04",
        "corpus_id": "mucs",
        "clip_id": "mucs2021_847066_Bmcrju1ByfdrXE9P_0088",
        "speaker_id": "847066",
        "upstream_license": "CC BY-SA 4.0",
        "action_kind": "desktop_press_escape",
        "redistributed_in_repo": False,
    },
    {
        "smoke_id": "LOGATRA-01",
        "corpus_id": "logatra",
        "clip_id": "heldout_yt_y6gnQMulLiw_003",
        "speaker_id": "y6gnQMulLiw",
        "upstream_license": "CC BY 3.0",
        "action_kind": "heldout_hinglish_asr_check",
        "redistributed_in_repo": False,
    },
)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = line.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise ValueError(f"Malformed JSON at {path}:{lineno}: {exc}") from exc
        if not isinstance(obj, dict):
            raise ValueError(f"Expected JSON object at {path}:{lineno}")
        rows.append(obj)
    return rows


def validate_relative_audio_path(hv2a_dir: Path, relpath: str) -> Path:
    if not relpath or relpath.startswith("/") or relpath.startswith("\\"):
        raise ValueError(f"Audio path must be relative: {relpath!r}")
    if ":" in relpath or ".." in Path(relpath).parts:
        raise ValueError(f"Unsafe audio relative path: {relpath!r}")
    if not relpath.startswith("audio/"):
        raise ValueError(f"Audio relative path must reside under 'audio/': {relpath!r}")
    resolved_root = hv2a_dir.resolve()
    resolved_file = (resolved_root / relpath).resolve()
    if not resolved_file.is_relative_to(resolved_root / "audio"):
        raise ValueError(f"Path traversal blocked for audio_relpath={relpath!r}")
    return resolved_file


def inspect_wav(wav_path: Path) -> dict[str, Any]:
    if not wav_path.is_file():
        raise FileNotFoundError(
            f"Missing local WAV file {wav_path}. Generate local audio first via "
            "'python bench/hv2a/generators/generate_synthetic_audio.py'."
        )
    with wave.open(str(wav_path), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        framerate = wf.getframerate()
        nframes = wf.getnframes()
    if channels != 1 or sampwidth != 2 or framerate != 16000:
        raise ValueError(
            f"Invalid WAV format for {wav_path}: channels={channels}, sampwidth={sampwidth}, sr={framerate}"
        )
    duration_s = round(nframes / float(framerate), 3)
    if duration_s <= 0.2:
        raise ValueError(f"WAV file too short ({duration_s}s): {wav_path}")
    return {
        "audio_sha256": sha256_file(wav_path),
        "audio_bytes": wav_path.stat().st_size,
        "duration_s": duration_s,
        "sample_rate_hz": framerate,
    }


def detect_pii_hits(text: str) -> list[str]:
    hits: list[str] = []
    for label, pattern in PII_PATTERNS:
        if pattern.search(text):
            hits.append(label)
    return hits


def validate_no_pii_in_item(item: dict[str, Any]) -> None:
    fields_to_check: list[tuple[str, str]] = [
        ("utterance_hinglish", str(item.get("utterance_hinglish", ""))),
        ("utterance_devanagari_mix", str(item.get("utterance_devanagari_mix", ""))),
    ]
    slots = item.get("expected_slots", {})
    if isinstance(slots, dict):
        for k, v in slots.items():
            fields_to_check.append((f"expected_slots.{k}", str(v)))
    for field_name, value in fields_to_check:
        hits = detect_pii_hits(value)
        if hits:
            raise ValueError(
                f"PII pattern(s) {hits} detected in {item.get('id')} ({field_name}={value!r})"
            )


def atomic_write_text(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.with_suffix(target.suffix + ".tmp")
    tmp_path.write_text(content, encoding="utf-8", newline="\n")
    os.replace(tmp_path, target)


def _build_single_benchmark_item(
    spec: SelectionSpec,
    hv2a_dir: Path,
    text_by_id: dict[str, dict[str, Any]],
    audio_by_key: dict[tuple[str, str, str], dict[str, Any]],
    text_manifest_path: Path,
    audio_manifest_path: Path,
    seen_clip_ids: set[str],
) -> dict[str, Any]:
    text_row = text_by_id.get(spec.source_text_id)
    if text_row is None:
        raise KeyError(f"Missing source_text_id={spec.source_text_id!r} in {text_manifest_path}")

    audio_row = audio_by_key.get((spec.source_text_id, spec.voice, spec.audio_profile))
    if audio_row is None:
        raise KeyError(
            f"Missing audio clip for ({spec.source_text_id}, {spec.voice}, {spec.audio_profile}) "
            f"in {audio_manifest_path}"
        )

    clip_id = str(audio_row["clip_id"])
    if clip_id in seen_clip_ids:
        raise ValueError(f"Duplicate clip_id: {clip_id}")
    seen_clip_ids.add(clip_id)

    relpath = str(audio_row["audio_relpath"]).replace("\\", "/")
    wav_path = validate_relative_audio_path(hv2a_dir, relpath)
    wav_info = inspect_wav(wav_path)

    source_category = str(text_row["category"])
    expected_source_cat = {
        "portals_read": "portal_read",
        "portals_submit": "portal_submit",
    }.get(spec.target_category, spec.target_category)
    if source_category != expected_source_cat:
        raise ValueError(
            f"Category mismatch for {spec.benchmark_id}: source={source_category!r}, "
            f"expected={expected_source_cat!r}"
        )

    raw_slots = text_row.get("slots", {})
    expected_slots = {str(k): str(v) for k, v in sorted(raw_slots.items())}

    item: dict[str, Any] = {
        "id": spec.benchmark_id,
        "schema_version": HV2A_SCHEMA_VERSION,
        "version": HV2A_VERSION,
        "license": HV2A_LICENSE,
        "clip_id": clip_id,
        "source_text_id": spec.source_text_id,
        "source": str(text_row["source"]),
        "target_category": spec.target_category,
        "portal": spec.portal,
        "task_type": str(text_row["task_type"]),
        "utterance_hinglish": str(text_row["utterance_hinglish"]),
        "utterance_devanagari_mix": str(text_row["utterance_devanagari_mix"]),
        "expected_intent": str(text_row["intent"]),
        "expected_domain": str(text_row["domain"]),
        "expected_recipe_id": spec.expected_recipe_id,
        "expected_slots": expected_slots,
        "expected_tier": str(text_row["expected_tier"]),
        "requires_handover": text_row.get("requires_handover"),
        "voice": spec.voice,
        "audio_profile": spec.audio_profile,
        "codec": str(audio_row["codec"]),
        "snr_db": audio_row.get("snr_db"),
        "audio_relpath": relpath,
        "audio_sha256": wav_info["audio_sha256"],
        "audio_bytes": wav_info["audio_bytes"],
        "duration_s": wav_info["duration_s"],
        "sample_rate_hz": wav_info["sample_rate_hz"],
        "tts_backend": str(audio_row.get("tts_backend", "edge-tts")),
        "redistributed_in_repo": False,
    }
    validate_no_pii_in_item(item)
    return item


def build_benchmark_items(hv2a_dir: Path) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    manifests_dir = hv2a_dir / "manifests"
    text_manifest_path = manifests_dir / "hv2a_text_intents_v0.jsonl"
    audio_manifest_path = manifests_dir / "hv2a_audio_manifest_v0.jsonl"
    datasets_path = manifests_dir / "datasets.json"

    text_rows = load_jsonl(text_manifest_path)
    audio_rows = load_jsonl(audio_manifest_path)
    datasets_meta = json.loads(datasets_path.read_text(encoding="utf-8"))

    text_by_id = {row["id"]: row for row in text_rows}
    audio_by_key = {
        (row["source_text_id"], row["voice"], row["augmentation"]): row
        for row in audio_rows
    }

    items: list[dict[str, Any]] = []
    seen_text_ids: set[str] = set()
    seen_clip_ids: set[str] = set()

    for spec in FROZEN_SELECTION:
        if spec.source_text_id in seen_text_ids:
            raise ValueError(f"Duplicate source_text_id in frozen selection: {spec.source_text_id}")
        seen_text_ids.add(spec.source_text_id)
        items.append(
            _build_single_benchmark_item(
                spec,
                hv2a_dir,
                text_by_id,
                audio_by_key,
                text_manifest_path,
                audio_manifest_path,
                seen_clip_ids,
            )
        )

    if len(items) != 25:
        raise ValueError(f"Expected exactly 25 HV2A v0 benchmark items, got {len(items)}")

    by_category = Counter(i["target_category"] for i in items)
    by_task_type = Counter(i["task_type"] for i in items)
    by_profile = Counter(i["audio_profile"] for i in items)
    by_voice = Counter(i["voice"] for i in items)
    by_intent = Counter(i["expected_intent"] for i in items)
    by_tier = Counter(i["expected_tier"] for i in items)
    by_handover = Counter(str(i["requires_handover"]) for i in items)
    by_portal_read = sorted(
        i["portal"] for i in items if i["target_category"] == "portals_read" and i["portal"]
    )
    by_portal_submit = sorted(
        i["portal"] for i in items if i["target_category"] == "portals_submit" and i["portal"]
    )

    assert set(by_category.keys()) == set(REQUIRED_TARGET_CATEGORIES)
    assert set(by_profile.keys()) == set(REQUIRED_AUDIO_PROFILES)
    assert set(by_voice.keys()) == set(REQUIRED_VOICES)
    assert by_task_type["recipe"] == 15 and by_task_type["open_ended"] == 10
    assert by_portal_read == sorted(REQUIRED_PORTALS)
    assert by_portal_submit == sorted(REQUIRED_PORTALS)

    jsonl_text = "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in items)
    benchmark_sha256 = sha256_bytes(jsonl_text.encode("utf-8"))

    # Aggregate deterministic checksum of the ordered audio WAV SHA-256 list.
    wav_bundle_hash_input = "\n".join(
        f"{item['id']}:{item['audio_relpath']}:{item['audio_sha256']}" for item in items
    ).encode("utf-8")
    audio_checksum_tree_sha256 = sha256_bytes(wav_bundle_hash_input)

    corpus_inventory: list[dict[str, Any]] = []
    for ds in datasets_meta.get("datasets", []):
        corpus_inventory.append(
            {
                "id": ds["id"],
                "name": ds["name"],
                "role": ds["role"],
                "modality": ds["modality"],
                "language": ds["language"],
                "splits": ds["splits"],
                "gated": bool(ds.get("gated", False)),
                "license": ds["license"],
                "upstream_url": ds["upstream_url"],
                "redistributed_in_repo": False,
            }
        )

    total_duration_s = round(sum(float(i["duration_s"]) for i in items), 3)

    release: dict[str, Any] = {
        "schema_version": HV2A_RELEASE_SCHEMA_VERSION,
        "dataset": "HV2A",
        "full_name": "HV2A: Hinglish Voice-to-Action Benchmark",
        "version": HV2A_VERSION,
        "license": HV2A_LICENSE,
        "license_code": HV2A_CODE_LICENSE,
        "publisher": "Anvikta Labs (anvikta-labs/karta)",
        "redistributes_third_party_audio": False,
        "contains_real_pii": False,
        "counts": {
            "benchmark_voice_tasks": len(items),
            "benchmark_recipe_tasks": by_task_type["recipe"],
            "benchmark_open_ended_tasks": by_task_type["open_ended"],
            "text_intent_pool": len(text_rows),
            "synthetic_audio_pool": len(audio_rows),
            "paired_asr_eval_subset": sum(1 for a in audio_rows if a.get("eval_subset")),
            "real_human_smoke_references": len(REAL_HUMAN_SMOKE_REFERENCES),
            "upstream_corpora_cataloged": len(corpus_inventory),
        },
        "benchmark_split": {
            "manifest_relpath": "manifests/hv2a_v0_benchmark.jsonl",
            "manifest_sha256": benchmark_sha256,
            "audio_checksum_tree_sha256": audio_checksum_tree_sha256,
            "total_items": len(items),
            "total_duration_s": total_duration_s,
            "mean_duration_s": round(total_duration_s / len(items), 3),
            "sample_rate_hz": 16000,
            "by_target_category": {k: by_category[k] for k in REQUIRED_TARGET_CATEGORIES},
            "by_task_type": {k: by_task_type[k] for k in VALID_TASK_TYPES},
            "by_audio_profile": {k: by_profile[k] for k in REQUIRED_AUDIO_PROFILES},
            "by_voice": {k: by_voice[k] for k in REQUIRED_VOICES},
            "by_expected_tier": {k: by_tier[k] for k in VALID_TIERS if by_tier[k] > 0},
            "by_intent": dict(sorted(by_intent.items())),
            "by_handover": dict(sorted(by_handover.items())),
            "portals_read_coverage": list(REQUIRED_PORTALS),
            "portals_submit_coverage": list(REQUIRED_PORTALS),
        },
        "source_manifests": {
            "hv2a_text_intents_v0.jsonl": {
                "relpath": "manifests/hv2a_text_intents_v0.jsonl",
                "rows": len(text_rows),
                "sha256": sha256_file(text_manifest_path),
                "license": HV2A_LICENSE,
            },
            "hv2a_audio_manifest_v0.jsonl": {
                "relpath": "manifests/hv2a_audio_manifest_v0.jsonl",
                "rows": len(audio_rows),
                "sha256": sha256_file(audio_manifest_path),
                "license": HV2A_LICENSE,
            },
            "datasets.json": {
                "relpath": "manifests/datasets.json",
                "datasets": len(corpus_inventory),
                "sha256": sha256_file(datasets_path),
                "license": HV2A_LICENSE,
            },
        },
        "real_human_smoke_split": {
            "description": (
                "Non-redistributed real human Indian Hinglish smoke check references "
                "(4 distinct MUCS 2021 speakers + 1 Logatra held-out Hinglish clip). "
                "Interactive live-mic verification uses 'karta voice record-smoke --count 4'."
            ),
            "redistributes_audio": False,
            "references": list(REAL_HUMAN_SMOKE_REFERENCES),
        },
        "corpus_inventory": corpus_inventory,
    }

    return items, release


def serialize_outputs(
    items: list[dict[str, Any]], release: dict[str, Any]
) -> tuple[str, str]:
    jsonl_text = "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in items)
    release_text = json.dumps(release, indent=2, ensure_ascii=False) + "\n"
    return jsonl_text, release_text


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build or verify the frozen HV2A v0 benchmark dataset manifests."
    )
    default_hv2a_dir = Path(__file__).resolve().parent.parent
    parser.add_argument(
        "--hv2a-dir",
        type=Path,
        default=default_hv2a_dir,
        help="Path to bench/hv2a directory (default: auto-detected).",
    )
    parser.add_argument(
        "--benchmark-out",
        type=Path,
        default=None,
        help="Output path for hv2a_v0_benchmark.jsonl.",
    )
    parser.add_argument(
        "--release-out",
        type=Path,
        default=None,
        help="Output path for hv2a_v0_release.json.",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify existing manifests match freshly generated outputs without writing.",
    )
    args = parser.parse_args(argv)

    hv2a_dir: Path = args.hv2a_dir.resolve()
    benchmark_out: Path = (
        args.benchmark_out.resolve()
        if args.benchmark_out is not None
        else hv2a_dir / "manifests" / "hv2a_v0_benchmark.jsonl"
    )
    release_out: Path = (
        args.release_out.resolve()
        if args.release_out is not None
        else hv2a_dir / "manifests" / "hv2a_v0_release.json"
    )

    items, release = build_benchmark_items(hv2a_dir)
    jsonl_text, release_text = serialize_outputs(items, release)

    if args.check:
        if not benchmark_out.is_file() or not release_out.is_file():
            print(
                f"ERROR: Missing output file(s): {benchmark_out} or {release_out}",
                file=sys.stderr,
            )
            return 1
        actual_jsonl = benchmark_out.read_text(encoding="utf-8")
        actual_release = release_out.read_text(encoding="utf-8")
        if actual_jsonl != jsonl_text:
            print(f"ERROR: {benchmark_out} is out of date.", file=sys.stderr)
            return 1
        if actual_release != release_text:
            print(f"ERROR: {release_out} is out of date.", file=sys.stderr)
            return 1
        print(
            f"OK: HV2A v{HV2A_VERSION} verified ({len(items)} items, "
            f"sha256={release['benchmark_split']['manifest_sha256'][:16]}...)"
        )
        return 0

    atomic_write_text(benchmark_out, jsonl_text)
    atomic_write_text(release_out, release_text)

    print(
        f"Built HV2A v{HV2A_VERSION}: {len(items)} items -> {benchmark_out}\n"
        f"  Release manifest: {release_out}\n"
        f"  Manifest SHA-256: {release['benchmark_split']['manifest_sha256']}\n"
        f"  Audio tree SHA-256: {release['benchmark_split']['audio_checksum_tree_sha256']}\n"
        f"  Categories: {release['benchmark_split']['by_target_category']}\n"
        f"  Task types: {release['benchmark_split']['by_task_type']}\n"
        f"  Audio profiles: {release['benchmark_split']['by_audio_profile']}\n"
        f"  Voices: {release['benchmark_split']['by_voice']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
