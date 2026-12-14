"""Verification test suite for the frozen HV2A v0 dataset release."""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path

import pytest

SCRIPTS_DIR = Path(__file__).resolve().parent
HV2A_DIR = SCRIPTS_DIR.parent
REPO_ROOT = HV2A_DIR.parent.parent
MANIFESTS_DIR = HV2A_DIR / "manifests"

BENCHMARK_JSONL = MANIFESTS_DIR / "hv2a_v0_benchmark.jsonl"
RELEASE_JSON = MANIFESTS_DIR / "hv2a_v0_release.json"
DATASET_CARD_MD = HV2A_DIR / "HV2A_v0.md"

if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import build_hv2a_v0 as builder  # noqa: E402

SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

REQUIRED_ITEM_FIELDS = {
    "id",
    "schema_version",
    "version",
    "license",
    "clip_id",
    "source_text_id",
    "source",
    "target_category",
    "portal",
    "task_type",
    "utterance_hinglish",
    "utterance_devanagari_mix",
    "expected_intent",
    "expected_domain",
    "expected_recipe_id",
    "expected_slots",
    "expected_tier",
    "requires_handover",
    "voice",
    "audio_profile",
    "codec",
    "snr_db",
    "audio_relpath",
    "audio_sha256",
    "audio_bytes",
    "duration_s",
    "sample_rate_hz",
    "tts_backend",
    "redistributed_in_repo",
}


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_hv2a_v0_benchmark_has_25_valid_items() -> None:
    assert BENCHMARK_JSONL.is_file(), f"Missing {BENCHMARK_JSONL}"
    rows = builder.load_jsonl(BENCHMARK_JSONL)
    assert len(rows) == 25

    expected_ids = [f"HV2A-{i:02d}" for i in range(1, 26)]
    assert [r["id"] for r in rows] == expected_ids
    assert len({r["clip_id"] for r in rows}) == 25
    assert len({r["source_text_id"] for r in rows}) == 25

    for row in rows:
        missing = REQUIRED_ITEM_FIELDS - set(row.keys())
        assert not missing, f"{row['id']} missing fields: {missing}"
        assert row["schema_version"] == "hv2a_v0_benchmark"
        assert row["version"] == "0.1.0"
        assert row["license"] == "CC-BY-4.0"
        assert row["task_type"] in builder.VALID_TASK_TYPES
        assert row["target_category"] in builder.REQUIRED_TARGET_CATEGORIES
        assert row["audio_profile"] in builder.REQUIRED_AUDIO_PROFILES
        assert row["voice"] in builder.REQUIRED_VOICES
        assert row["expected_tier"] in builder.VALID_TIERS
        assert row["requires_handover"] in builder.VALID_HANDOVERS
        assert isinstance(row["expected_slots"], dict)
        assert all(isinstance(k, str) and isinstance(v, str) for k, v in row["expected_slots"].items())
        assert isinstance(row["utterance_hinglish"], str) and row["utterance_hinglish"].strip()
        assert isinstance(row["utterance_devanagari_mix"], str) and row["utterance_devanagari_mix"].strip()
        assert SHA256_RE.match(row["audio_sha256"]), f"Invalid SHA-256 in {row['id']}"
        assert row["sample_rate_hz"] == 16000
        assert row["duration_s"] > 0.2
        assert row["audio_bytes"] > 1000
        assert row["redistributed_in_repo"] is False

        # Ensure safe relative POSIX path under audio/
        rel = row["audio_relpath"]
        assert rel.startswith("audio/") and rel.endswith(".wav")
        assert "\\" not in rel and ".." not in rel and ":" not in rel

        # If local WAV exists on this machine, verify exact SHA-256 and byte length!
        local_wav = HV2A_DIR / rel
        if local_wav.is_file():
            assert _sha256_file(local_wav) == row["audio_sha256"], f"WAV SHA-256 mismatch for {row['id']}"
            assert local_wav.stat().st_size == row["audio_bytes"], f"WAV size mismatch for {row['id']}"


def test_hv2a_v0_stratification_coverage() -> None:
    rows = builder.load_jsonl(BENCHMARK_JSONL)

    by_profile = Counter(r["audio_profile"] for r in rows)
    assert set(by_profile.keys()) == set(builder.REQUIRED_AUDIO_PROFILES)
    assert all(count >= 6 for count in by_profile.values()), f"Unbalanced profiles: {by_profile}"

    by_voice = Counter(r["voice"] for r in rows)
    assert set(by_voice.keys()) == set(builder.REQUIRED_VOICES)
    assert all(count == 5 for count in by_voice.values()), f"Expected 5 per voice, got {by_voice}"

    by_task_type = Counter(r["task_type"] for r in rows)
    assert by_task_type == {"recipe": 15, "open_ended": 10}

    by_category = Counter(r["target_category"] for r in rows)
    assert by_category == {
        "browser": 5,
        "desktop": 5,
        "files": 5,
        "portals_read": 5,
        "portals_submit": 5,
    }

    portals_read = {r["portal"] for r in rows if r["target_category"] == "portals_read"}
    portals_submit = {r["portal"] for r in rows if r["target_category"] == "portals_submit"}
    assert portals_read == set(builder.REQUIRED_PORTALS)
    assert portals_submit == set(builder.REQUIRED_PORTALS)


def test_hv2a_v0_zero_pii() -> None:
    rows = builder.load_jsonl(BENCHMARK_JSONL)
    for row in rows:
        builder.validate_no_pii_in_item(row)

    # Negative self-check on PII detector
    assert builder.detect_pii_hits("Call 9876543210 or email user@example.com") == [
        "indian_mobile_10_digit",
        "email_address",
    ]
    assert builder.detect_pii_hits("Aadhaar 2345 6789 0123") == ["aadhaar_12_digit"]
    assert builder.detect_pii_hits("PAN ABCDE1234F") == ["standalone_pan"]
    # Synthetic 15-char GSTIN must NOT false-positive as standalone PAN
    assert builder.detect_pii_hits("GSTIN 27AABCU9603R1ZM") == []


def test_hv2a_v0_release_metadata_and_checksums() -> None:
    assert RELEASE_JSON.is_file(), f"Missing {RELEASE_JSON}"
    release = json.loads(RELEASE_JSON.read_text(encoding="utf-8"))

    assert release["schema_version"] == "hv2a_v0_release"
    assert release["dataset"] == "HV2A"
    assert release["version"] == "0.1.0"
    assert release["license"] == "CC-BY-4.0"
    assert release["license_code"] == "Apache-2.0"
    assert release["redistributes_third_party_audio"] is False
    assert release["contains_real_pii"] is False

    assert release["counts"]["benchmark_voice_tasks"] == 25
    assert release["counts"]["benchmark_recipe_tasks"] == 15
    assert release["counts"]["benchmark_open_ended_tasks"] == 10
    assert release["counts"]["text_intent_pool"] == 250
    assert release["counts"]["synthetic_audio_pool"] == 2000
    assert release["counts"]["upstream_corpora_cataloged"] == 6

    split = release["benchmark_split"]
    assert split["manifest_relpath"] == "manifests/hv2a_v0_benchmark.jsonl"
    assert split["manifest_sha256"] == _sha256_file(BENCHMARK_JSONL)
    assert SHA256_RE.match(split["audio_checksum_tree_sha256"])

    # Verify source manifest SHA-256 checksums match disk
    for filename, meta in release["source_manifests"].items():
        manifest_path = HV2A_DIR / meta["relpath"]
        assert manifest_path.is_file(), f"Missing source manifest {filename}"
        assert meta["sha256"] == _sha256_file(manifest_path), f"Checksum mismatch for {filename}"

    # Verify real-human smoke references do not claim redistribution
    real_smoke = release["real_human_smoke_split"]
    assert real_smoke["redistributes_audio"] is False
    assert len(real_smoke["references"]) >= 4
    assert all(ref["redistributed_in_repo"] is False for ref in real_smoke["references"])


def test_hv2a_v0_zero_tracked_audio_in_git() -> None:
    proc = subprocess.run(
        ["git", "ls-files", "bench/hv2a"],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    tracked = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    forbidden_exts = (".wav", ".mp3", ".flac", ".ogg", ".opus", ".m4a", ".tar.gz", ".gguf", ".onnx")
    bad = [
        p
        for p in tracked
        if p.lower().endswith(forbidden_exts)
        or p.startswith("bench/hv2a/audio/")
        or p.startswith("bench/hv2a/data/")
    ]
    assert bad == [], f"Tracked audio/third-party data files found in Git: {bad}"


def test_hv2a_v0_dataset_card_present_and_complete() -> None:
    assert DATASET_CARD_MD.is_file(), f"Missing {DATASET_CARD_MD}"
    text = DATASET_CARD_MD.read_text(encoding="utf-8")
    for required_token in (
        "CC BY 4.0",
        "Apache-2.0",
        "0.1.0",
        "hv2a_v0_benchmark.jsonl",
        "hv2a_v0_release.json",
        "ambient_noise",
        "telegram_opus",
        "noisy_telegram",
        "portals_read",
        "portals_submit",
        "ATTRIBUTION.md",
        "```bibtex",
        "@dataset{",
    ):
        assert required_token in text, f"Dataset card missing expected section/token: {required_token}"


def test_hv2a_v0_builder_check_and_reproducibility(tmp_path: Path) -> None:
    # Ensure local WAVs exist before running --check / rebuild verification
    rows = builder.load_jsonl(BENCHMARK_JSONL)
    if not all((HV2A_DIR / r["audio_relpath"]).is_file() for r in rows):
        pytest.skip("Local synthesized WAV files not generated on this machine")

    assert builder.main(["--hv2a-dir", str(HV2A_DIR), "--check"]) == 0

    out_jsonl = tmp_path / "hv2a_v0_benchmark.jsonl"
    out_release = tmp_path / "hv2a_v0_release.json"
    rc = builder.main(
        [
            "--hv2a-dir",
            str(HV2A_DIR),
            "--benchmark-out",
            str(out_jsonl),
            "--release-out",
            str(out_release),
        ]
    )
    assert rc == 0
    assert out_jsonl.read_text(encoding="utf-8") == BENCHMARK_JSONL.read_text(encoding="utf-8")
    assert out_release.read_text(encoding="utf-8") == RELEASE_JSON.read_text(encoding="utf-8")
