#!/usr/bin/env python3
"""Unit tests for Karta HV2A Hinglish-aware ASR metrics (`asr_metrics.py`)."""

from __future__ import annotations

import sys
import unicodedata
from pathlib import Path

import pytest

# Ensure `bakeoff/` directory is importable regardless of pytest rootdir
BAKEOFF_DIR = Path(__file__).resolve().parent
if str(BAKEOFF_DIR) not in sys.path:
    sys.path.insert(0, str(BAKEOFF_DIR))

from asr_metrics import (  # noqa: E402
    LITE_ASR_DISK_BUDGET_MB,
    LITE_ASR_RAM_BUDGET_MB,
    UtteranceResult,
    aggregate_metrics,
    check_fits_lite_8gb,
    compute_cer_pair,
    compute_wer_pair,
    contains_devanagari,
    devanagari_to_roman,
    edit_distance,
    normalize_hinglish,
    normalize_raw,
    percentile,
    script_profile,
)


def test_normalize_raw_unicode_nfc_digits_and_punctuation() -> None:
    # Decomposed nukta (क + U+093C) vs precomposed (क़ U+0958)
    decomposed = "क\u093cलम"
    precomposed = unicodedata.normalize("NFC", decomposed)
    assert normalize_raw(decomposed) == normalize_raw(precomposed)

    # Devanagari digits + punctuation + danda + internal number comma
    text = "  कल सुबह ₹1,500 की ट्रेन १२३४५ चेक करो।  "
    assert normalize_raw(text) == "कल सुबह 1500 की ट्रेन 12345 चेक करो"

    # Preserves Latin lowercase while keeping Devanagari matras intact
    mixed = "Kal Subah, Delhi से Jaipur की Train!"
    assert normalize_raw(mixed) == "kal subah delhi से jaipur की train"


def test_script_profile_and_contains_devanagari() -> None:
    assert contains_devanagari("कल सुबह") is True
    assert contains_devanagari("kal subah") is False
    assert script_profile("कल सुबह") == "devanagari"
    assert script_profile("Kal subah train check karo") == "latin"
    assert script_profile("कल सुबह Delhi से Jaipur") == "mixed"
    assert script_profile("12345 !!!") == "empty"


def test_devanagari_to_roman_schwa_deletion_and_nasals() -> None:
    assert devanagari_to_roman("कल सुबह") == "kal subah"
    assert devanagari_to_roman("जयपुर") == "jaypur"
    assert normalize_hinglish("जयपुर") == normalize_hinglish("Jaipur")
    assert devanagari_to_roman("करना") == "karnaa"
    assert normalize_hinglish("करना") == "karna"
    assert devanagari_to_roman("मुंबई").startswith("mumb")
    assert devanagari_to_roman("बंद") == "band"
    assert devanagari_to_roman("न") == "na"
    assert devanagari_to_roman("पत्र") == "patra"
    # Mixed script preserves Latin words unchanged
    assert devanagari_to_roman("कल Delhi से Jaipur") == "kal Delhi se Jaipur"


def test_cross_script_hinglish_normalization_bridges_script_gap() -> None:
    ref_roman = "Kal subah Jaipur ki train check karo"
    hyp_mixed = "कल सुबह Jaipur की train check करो"

    # Raw WER penalizes Devanagari vs Roman tokens (4 of 7 words differ in script)
    _, _, wer_raw = compute_wer_pair(ref_roman, hyp_mixed, phonetic=False)
    assert wer_raw > 0.5

    # Script-normalized WER recognizes exact phonetic equivalence
    _, _, wer_norm = compute_wer_pair(ref_roman, hyp_mixed, phonetic=True)
    _, _, cer_norm = compute_cer_pair(ref_roman, hyp_mixed, phonetic=True)
    assert wer_norm == 0.0
    assert cer_norm == 0.0


def test_cross_script_pure_hindi_devanagari_vs_roman() -> None:
    ref_dev = "आज मौसम बहुत अच्छा है।"
    hyp_rom = "Aaj mausam bahut achha hai"

    _, _, wer_raw = compute_wer_pair(ref_dev, hyp_rom, phonetic=False)
    _, _, wer_norm = compute_wer_pair(ref_dev, hyp_rom, phonetic=True)
    assert wer_raw == 1.0
    assert wer_norm == 0.0


def test_phonetic_normalization_handles_common_hinglish_variants() -> None:
    assert normalize_hinglish("Aaj shaam mein haan bolo") == normalize_hinglish("Aj sham me han bolo")
    assert normalize_hinglish("Phone number phir se check karo") == normalize_hinglish(
        "Fone number fir se check karo"
    )
    assert normalize_hinglish("Nahin main wahan hoon") == normalize_hinglish("Nahi me vahan hu")


def test_normalization_does_not_mask_real_asr_errors() -> None:
    # Distinct cities / actions must remain distinct errors!
    _, _, wer_cities = compute_wer_pair(
        "Delhi se Jaipur ki train", "Mumbai se Chennai ki bus", phonetic=True
    )
    assert wer_cities >= 0.6

    _, _, wer_action = compute_wer_pair("ticket book karo", "ticket cancel karo", phonetic=True)
    assert abs(wer_action - (1 / 3)) < 1e-6

    # Empty hypothesis on non-empty reference -> 100% WER/CER
    _, _, wer_empty = compute_wer_pair("ruko band karo", "", phonetic=True)
    _, _, cer_empty = compute_cer_pair("ruko band karo", "", phonetic=True)
    assert wer_empty == 1.0
    assert cer_empty == 1.0


def test_edit_distance_and_optional_jiwer_parity() -> None:
    assert edit_distance(["a", "b", "c"], ["a", "b", "c"]) == 0
    assert edit_distance(["a", "b", "c"], ["a", "x", "c"]) == 1
    assert edit_distance([], ["a", "b"]) == 2
    assert edit_distance(["a", "b"], []) == 2

    # Cross-check against jiwer if available in the active environment
    try:
        import jiwer  # type: ignore
    except ImportError:
        return

    ref = "kal subah delhi se jaipur ki train check karo"
    hyp = "kal shaam delhi se jodhpur ki train check karo"
    _, _, our_wer = compute_wer_pair(ref, hyp, phonetic=False)
    jiwer_wer = jiwer.wer(normalize_raw(ref), normalize_raw(hyp))
    assert abs(our_wer - jiwer_wer) < 1e-6


def test_percentile_calculations() -> None:
    assert percentile([], 50) == 0.0
    assert percentile([42.0], 95) == 42.0
    vals = [100.0, 200.0, 300.0, 400.0, 500.0]
    assert percentile(vals, 50) == 300.0
    assert abs(percentile(vals, 95) - 480.0) < 1e-6
    with pytest.raises(ValueError):
        percentile(vals, 105.0)


def test_check_fits_lite_8gb() -> None:
    assert check_fits_lite_8gb(450.0, 250.0) is True
    assert check_fits_lite_8gb(LITE_ASR_RAM_BUDGET_MB, LITE_ASR_DISK_BUDGET_MB) is True
    # Exceeds RAM budget (e.g. Gemma 4 E2B ~3.6 GB RSS)
    assert check_fits_lite_8gb(3600.0, 3240.0) is False
    # CT2 disk might be 1547 MB, but Rust GGML Q5_0 deploy size is 547 MB + low RSS
    assert check_fits_lite_8gb(750.0, 1547.0, rust_deploy_disk_mb=547.0) is True
    # Even if Rust deploy disk is small, high RSS fails Lite budget
    assert check_fits_lite_8gb(1450.0, 500.0, rust_deploy_disk_mb=200.0) is False


def test_aggregate_metrics_end_to_end() -> None:
    rows = [
        UtteranceResult(
            utterance_id="u1",
            dataset="hv2a_synth",
            reference="Kal subah Delhi se Jaipur ki train dekho",
            hypothesis="कल सुबह Delhi से Jaipur की train देखो",
            audio_duration_s=4.0,
            compute_time_s=0.8,
            augmentation="clean",
        ),
        UtteranceResult(
            utterance_id="u2",
            dataset="hv2a_synth",
            reference="Ruko abhi band karo",
            hypothesis="ruko abhi band karo",
            audio_duration_s=2.0,
            compute_time_s=0.4,
            augmentation="telegram_opus",
        ),
        UtteranceResult(
            utterance_id="u3",
            dataset="hv2a_synth",
            reference="GSTIN status check karo",
            hypothesis="GSTIN check karo",
            audio_duration_s=2.0,
            compute_time_s=1.2,
            augmentation="noisy_telegram",
        ),
    ]
    agg = aggregate_metrics(rows, peak_rss_mb=520.0, model_disk_mb=250.0)
    assert agg.sample_count == 3
    assert agg.error_count == 0
    assert abs(agg.total_audio_s - 8.0) < 1e-6
    assert abs(agg.total_compute_s - 2.4) < 1e-6
    assert abs(agg.rtf - 0.3) < 1e-6
    # u1 has 0 normalized word edits, u2 has 0, u3 has 1 deletion ("status") out of 8+4+4=16 words
    assert agg.word_edits_norm == 1
    assert agg.ref_words_norm == 16
    assert abs(agg.wer_norm - (1 / 16)) < 1e-6
    # Raw WER is higher because u1 is Devanagari vs Romanized
    assert agg.wer_raw > agg.wer_norm
    assert agg.latency_p50_ms == 800.0
    assert agg.latency_p95_ms > 1100.0
    assert agg.fits_lite_8gb is True
    d = agg.to_dict()
    for key in (
        "wer_raw",
        "cer_raw",
        "wer_norm",
        "cer_norm",
        "rtf",
        "latency_p50_ms",
        "latency_p95_ms",
        "peak_rss_mb",
        "model_disk_mb",
        "fits_lite_8gb",
    ):
        assert key in d


def test_bakeoff_path_traversal_rejected_and_stratification(tmp_path: Path) -> None:
    import asr_bakeoff  # noqa: E402

    # Path traversal, cross-drive, and NTFS ADS paths must raise ValueError
    with pytest.raises(ValueError):
        asr_bakeoff._resolve_safe_audio_path("../../Windows/System32/cmd.exe", [tmp_path])
    with pytest.raises(ValueError):
        asr_bakeoff._resolve_safe_audio_path("C:\\Windows\\System32\\cmd.exe", [tmp_path])
    with pytest.raises(ValueError):
        asr_bakeoff._resolve_safe_audio_path("D:/evil/clip.wav", [tmp_path])
    with pytest.raises(ValueError):
        asr_bakeoff._resolve_safe_audio_path("D:relative.wav", [tmp_path])
    with pytest.raises(ValueError):
        asr_bakeoff._resolve_safe_audio_path("audio/clip.wav:ntfs_ads", [tmp_path])
    with pytest.raises(ValueError):
        asr_bakeoff._resolve_safe_audio_path("bad\x00path.wav", [tmp_path])

    # Safe relative path resolves cleanly inside allowed root
    wav = tmp_path / "audio" / "clip.wav"
    wav.parent.mkdir(parents=True, exist_ok=True)
    wav.write_bytes(b"RIFF")
    resolved = asr_bakeoff._resolve_safe_audio_path("audio/clip.wav", [tmp_path])
    assert resolved == wav.resolve()

    # Stratification balances evenly across augmentations deterministically
    augs = ["clean", "ambient_noise", "telegram_opus", "noisy_telegram"]
    samples = [
        asr_bakeoff.AudioSample(
            sample_id=f"s-{i:03d}",
            dataset="hv2a_synth",
            audio_path=wav,
            reference_text="kal subah train dekho",
            duration_s=2.5,
            augmentation=augs[i % 4],
        )
        for i in range(40)
    ]
    strat_a = asr_bakeoff.stratify_samples(samples, limit=12, seed=42)
    strat_b = asr_bakeoff.stratify_samples(samples, limit=12, seed=42)
    assert [s.sample_id for s in strat_a] == [s.sample_id for s in strat_b]
    assert len(strat_a) == 12
    counts = {a: sum(1 for s in strat_a if s.augmentation == a) for a in augs}
    assert counts == {a: 3 for a in augs}


def test_bakeoff_dry_run_cli_and_loopback_guard(capsys: pytest.CaptureFixture[str]) -> None:
    import json
    import asr_bakeoff  # noqa: E402

    rc = asr_bakeoff.main(["--dry-run", "--models", "whisper-small,gemma-4-e2b-audio", "--limit", "10"])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["dry_run"] is True
    assert [c["id"] for c in out["candidates"]] == ["whisper-small", "gemma-4-e2b-audio"]

    # Loopback helper rejects invalid ports and malformed paths
    with pytest.raises(ValueError):
        asr_bakeoff._loopback_http_json(80, "/health")
    with pytest.raises(ValueError):
        asr_bakeoff._loopback_http_json(8080, "http://evil.example/steal")

    # Peak RSS measurement must return a real positive MB value for current process
    assert asr_bakeoff.get_process_peak_rss_mb() > 1.0

