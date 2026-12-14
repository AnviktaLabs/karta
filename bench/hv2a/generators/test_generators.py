"""Unit tests for HV2A Hinglish text intent & synthetic audio generators."""

from __future__ import annotations

import asyncio
import json
import math
import shutil
import sys
import wave
from pathlib import Path

import numpy as np
import pytest

GENERATORS_DIR = Path(__file__).resolve().parent
if str(GENERATORS_DIR) not in sys.path:
    sys.path.insert(0, str(GENERATORS_DIR))

import generate_hinglish_intents as text_gen  # noqa: E402
import generate_synthetic_audio as audio_gen  # noqa: E402


def test_template_records_deterministic_and_schema_valid() -> None:
    first = text_gen.build_template_records()
    second = text_gen.build_template_records()
    assert first == second
    assert 200 <= len(first) <= 260

    intents = {r["intent"] for r in first}
    assert intents == text_gen.VALID_INTENTS

    tiers = {r["expected_tier"] for r in first}
    assert tiers == text_gen.VALID_TIERS

    handovers = {r["requires_handover"] for r in first}
    assert handovers == text_gen.VALID_HANDOVERS

    categories = {r["category"] for r in first}
    assert categories == text_gen.VALID_CATEGORIES

    task_types = {r["task_type"] for r in first}
    assert task_types == text_gen.VALID_TASK_TYPES

    # All 5 canonical portal domains must appear verbatim (required by week1-exit-criteria.test.ts)
    exact_domains = {r["domain"] for r in first}
    for canonical in ("irctc.co.in", "gst.gov.in", "digilocker.gov.in", "web.umang.gov.in", "parivahan.gov.in"):
        assert canonical in exact_domains, f"Missing exact canonical domain {canonical}"

    # All 5 Indian portals must be covered in both portal_read and portal_submit
    portal_domains = {
        "irctc": "irctc.co.in",
        "gst": "gst.gov.in",
        "digilocker": "digilocker.gov.in",
        "umang": "umang.gov.in",
        "parivahan": "parivahan.gov.in",
    }
    for portal_key, domain_substr in portal_domains.items():
        read_hits = [r for r in first if r["category"] == "portal_read" and domain_substr in r["domain"]]
        submit_hits = [r for r in first if r["category"] == "portal_submit" and domain_substr in r["domain"]]
        assert len(read_hits) >= 4, f"Missing portal_read coverage for {portal_key}"
        assert len(submit_hits) >= 4, f"Missing portal_submit coverage for {portal_key}"


def test_devanagari_to_hinglish_transliteration() -> None:
    out = text_gen.devanagari_to_hinglish("कल दिल्ली का मौसम 25°C रहेगा।")
    assert not text_gen._DEVANAGARI_RE.search(out)
    assert "25" in out
    assert "delhi" in out.lower()
    assert "mausam" in out.lower()

    mixed = text_gen.devanagari_to_hinglish("IRCTC पर ट्रेन का status चेक करो")
    assert "IRCTC" in mixed
    assert "train" in mixed.lower()
    assert "status" in mixed
    assert not text_gen._DEVANAGARI_RE.search(mixed)

    digits = text_gen.devanagari_to_hinglish("२०२६")
    assert digits == "2026"


def test_load_optional_massive_seeds_balanced_and_clean(tmp_path: Path) -> None:
    massive_file = tmp_path / "hi-IN.jsonl"
    rows = [
        {
            "id": "101",
            "intent": "weather_query",
            "utt": "कल दिल्ली का मौसम कैसा रहेगा",
            "annot_utt": "[date : कल] [place_name : दिल्ली] का मौसम कैसा रहेगा",
        },
        {
            "id": "102",
            "intent": "email_sendemail",
            "utt": "राहुल को मीटिंग के बारे में ईमेल भेजो",
            "annot_utt": "[person : राहुल] को मीटिंग के बारे में ईमेल भेजो",
        },
        {
            "id": "103",
            "intent": "transport_query",
            "utt": "दिल्ली से जयपुर की ट्रेन कितने बजे है",
            "annot_utt": "[place_name : दिल्ली] से [place_name : जयपुर] की ट्रेन कितने बजे है",
        },
        {
            "id": "104",
            "intent": "transport_query",
            "utt": "यहाँ से एयरपोर्ट जाने के लिए टैक्सी बुक करो",  # non-train -> filtered
            "annot_utt": "यहाँ से एयरपोर्ट जाने के लिए टैक्सी बुक करो",
        },
        {
            "id": "105",
            "intent": "qa_factoid",
            "utt": "भारत के राष्ट्रपति कौन हैं बताओ",
            "annot_utt": "भारत के राष्ट्रपति कौन हैं बताओ",
        },
        {
            "id": "106",
            "intent": "weather_query",
            "utt": "ओली कल दिल्ली का मौसम कैसा रहेगा",  # wake-word -> filtered
            "annot_utt": "ओली कल दिल्ली का मौसम कैसा रहेगा",
        },
    ]
    massive_file.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

    imported = text_gen.load_optional_massive_seeds(massive_file, max_rows=10)
    assert len(imported) == 4
    assert all(r["source"] == "massive_hi_in_seed" for r in imported)
    assert all(not text_gen._DEVANAGARI_RE.search(r["utterance_hinglish"]) for r in imported)
    assert all(text_gen._DEVANAGARI_RE.search(r["utterance_devanagari_mix"]) for r in imported)
    weather_rec = next(r for r in imported if r["massive_intent"] == "weather_query")
    assert weather_rec["intent"] == "search_web"
    assert "place_name" in weather_rec["slots"]
    email_rec = next(r for r in imported if r["massive_intent"] == "email_sendemail")
    assert email_rec["expected_tier"] == "T2"
    assert email_rec["slots"].get("send") == "true"

    assert text_gen.load_optional_massive_seeds(tmp_path / "missing.jsonl", max_rows=10) == []


def test_text_generator_cli_atomic_output(tmp_path: Path) -> None:
    out_jsonl = tmp_path / "intents.jsonl"
    out_stats = tmp_path / "stats.json"
    rc = text_gen.main(["--out", str(out_jsonl), "--stats-out", str(out_stats)])
    assert rc == 0
    lines = [json.loads(line) for line in out_jsonl.read_text(encoding="utf-8").splitlines() if line.strip()]
    stats = json.loads(out_stats.read_text(encoding="utf-8"))
    assert stats["total"] == len(lines)
    assert stats["license"] == "CC BY 4.0"


def _make_speech_like_signal(duration_s: float = 1.0, sr: int = audio_gen.TARGET_SAMPLE_RATE) -> np.ndarray:
    """Create a deterministic speech-band multi-harmonic signal with short silence margins."""
    n = int(round(duration_s * sr))
    t = np.arange(n, dtype=np.float64) / float(sr)
    sig = (
        0.35 * np.sin(2.0 * math.pi * 180.0 * t)
        + 0.25 * np.sin(2.0 * math.pi * 540.0 * t)
        + 0.15 * np.sin(2.0 * math.pi * 1120.0 * t)
    ) * (0.65 + 0.35 * np.sin(2.0 * math.pi * 4.0 * t))
    margin = int(0.08 * sr)
    sig[:margin] = 0.0
    sig[-margin:] = 0.0
    return sig.astype(np.float32)


def test_path_traversal_blocked(tmp_path: Path) -> None:
    audio_root = tmp_path / "audio"
    audio_root.mkdir()
    safe = audio_gen.validate_safe_subpath(audio_root, audio_root / "clean" / "clip_01.wav")
    assert safe.is_relative_to(audio_root.resolve())

    with pytest.raises(ValueError, match="Path traversal blocked"):
        audio_gen.validate_safe_subpath(audio_root, audio_root / ".." / "escape.wav")


def test_wav_atomic_write_and_validation(tmp_path: Path) -> None:
    sig = _make_speech_like_signal(0.8)
    wav_path = tmp_path / "valid.wav"
    dur = audio_gen.atomic_write_wav(wav_path, sig)
    assert 0.79 <= dur <= 0.81

    loaded = audio_gen.read_and_validate_wav(wav_path)
    assert loaded is not None
    samples, loaded_dur = loaded
    assert abs(loaded_dur - dur) < 1e-4
    assert samples.shape == sig.shape

    # Too short (<= 0.2s) must fail validation
    short_path = tmp_path / "short.wav"
    audio_gen.atomic_write_wav(short_path, _make_speech_like_signal(0.1))
    assert audio_gen.read_and_validate_wav(short_path) is None

    # Pure silence must fail validation
    silent_path = tmp_path / "silent.wav"
    audio_gen.atomic_write_wav(silent_path, np.zeros(8000, dtype=np.float32))
    assert audio_gen.read_and_validate_wav(silent_path) is None

    # Wrong sample rate must fail validation
    wrong_sr = tmp_path / "wrong_sr.wav"
    with wave.open(str(wrong_sr), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(8000)
        wf.writeframes(np.full(4000, 1000, dtype="<i2").tobytes())
    assert audio_gen.read_and_validate_wav(wrong_sr) is None


def test_ambient_noise_dsp_deterministic_and_snr_calibrated() -> None:
    sr = audio_gen.TARGET_SAMPLE_RATE
    clean = _make_speech_like_signal(1.2, sr)

    rng1 = np.random.default_rng(audio_gen.deterministic_seed(42, "dsp:test1"))
    rng2 = np.random.default_rng(audio_gen.deterministic_seed(42, "dsp:test1"))
    noisy1 = audio_gen.apply_ambient_noise(clean, sr, snr_db=12.0, rng=rng1)
    noisy2 = audio_gen.apply_ambient_noise(clean, sr, snr_db=12.0, rng=rng2)

    assert np.allclose(noisy1, noisy2, atol=1e-6)
    assert float(np.max(np.abs(noisy1))) <= 0.961

    # Verify empirical SNR calibration against the echoed speech reference
    rng_ref = np.random.default_rng(audio_gen.deterministic_seed(42, "dsp:test1"))
    reverb_ref = audio_gen.apply_subtle_room_echo(clean, sr, rng_ref)
    noise_residual = noisy1.astype(np.float64) - reverb_ref
    speech_rms = audio_gen.compute_active_rms(reverb_ref)
    noise_rms = float(np.sqrt(np.mean(noise_residual**2)))
    measured_snr_db = 20.0 * math.log10(speech_rms / max(noise_rms, 1e-12))
    assert abs(measured_snr_db - 12.0) < 0.6

    # Higher SNR (18 dB) must have strictly lower residual noise power than lower SNR (10 dB)
    rng_hi = np.random.default_rng(99)
    rng_lo = np.random.default_rng(99)
    noisy_18 = audio_gen.apply_ambient_noise(clean, sr, snr_db=18.0, rng=rng_hi)
    noisy_10 = audio_gen.apply_ambient_noise(clean, sr, snr_db=10.0, rng=rng_lo)
    rng_r = np.random.default_rng(99)
    ref_r = audio_gen.apply_subtle_room_echo(clean, sr, rng_r)
    err_18 = float(np.mean((noisy_18 - ref_r) ** 2))
    err_10 = float(np.mean((noisy_10 - ref_r) ** 2))
    assert err_18 < err_10 * 0.25


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not available on PATH")
def test_telegram_opus_roundtrip_real_ffmpeg(tmp_path: Path) -> None:
    in_wav = tmp_path / "clean.wav"
    out_wav = tmp_path / "opus_decoded.wav"
    clean = _make_speech_like_signal(0.9)
    audio_gen.atomic_write_wav(in_wav, clean)

    dur = audio_gen.apply_telegram_opus_roundtrip(in_wav, out_wav, bitrate_kbps=20)
    assert dur > 0.8
    loaded = audio_gen.read_and_validate_wav(out_wav)
    assert loaded is not None

    with pytest.raises(ValueError, match="Invalid Opus bitrate"):
        audio_gen.apply_telegram_opus_roundtrip(in_wav, out_wav, bitrate_kbps=2)


def test_dry_run_plan_manifest_schema_and_stratification(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    manifest_in = tmp_path / "text.jsonl"
    audio_dir = tmp_path / "audio"
    records = text_gen.build_template_records()[:30]
    manifest_in.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in records) + "\n", encoding="utf-8")

    rc = audio_gen.main(
        [
            "--manifest",
            str(manifest_in),
            "--audio-dir",
            str(audio_dir),
            "--dry-run",
            "--seed",
            "42",
            "--eval-subset-size",
            "40",
        ]
    )
    assert rc == 0
    assert not audio_dir.exists()  # dry-run writes zero audio files

    payload = json.loads(capsys.readouterr().out)
    assert payload["dry_run"] is True
    assert payload["stats"]["total_clips"] == 30 * 2 * 4
    assert payload["stats"]["redistributes_third_party_audio"] is False

    required_fields = {
        "clip_id",
        "source_text_id",
        "audio_relpath",
        "text_hinglish",
        "text_devanagari_mix",
        "voice",
        "tts_backend",
        "augmentation",
        "snr_db",
        "codec",
        "rate",
        "duration_s",
        "intent",
        "category",
        "task_type",
        "expected_tier",
        "requires_handover",
        "eval_subset",
    }
    for sample in payload["sample_records"]:
        assert required_fields.issubset(sample.keys())
        assert ".." not in sample["audio_relpath"]

    eval_summary = payload["stratified_eval_subset_summary"]
    assert eval_summary["count"] == 40
    assert set(eval_summary["by_augmentation"].keys()) == set(audio_gen.VALID_AUGMENTATIONS)
    assert len(set(eval_summary["by_augmentation"].values())) == 1  # exact 10/10/10/10 balance


def test_backends_metadata_and_license_hygiene() -> None:
    for name in ("edge-tts", "indic-parler"):
        backend = audio_gen.get_backend(name)
        assert backend.redistributes_third_party_audio is False
        assert len(backend.default_voices()) >= 4
        assert "redistributes_third_party_audio=false" in backend.license_note


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not available on PATH")
def test_execute_generation_and_resume_skips_existing(tmp_path: Path) -> None:
    class FakeTTSBackend(audio_gen.TTSBackend):
        name = "fake-tts"
        license_note = "unit test synthetic tone; redistributes_third_party_audio=false"
        redistributes_third_party_audio = False

        def __init__(self) -> None:
            self.calls = 0

        def default_voices(self) -> list[str]:
            return ["hi-IN-SwaraNeural", "en-IN-NeerjaNeural"]

        async def resolve_voices(self, requested: list[str] | None) -> list[str]:
            return requested or self.default_voices()

        async def synthesize_to_wav(
            self,
            text: str,
            voice: str,
            rate: str,
            pitch: str,
            out_wav: Path,
            ffmpeg_bin: str = "ffmpeg",
        ) -> float:
            del text, voice, rate, pitch, ffmpeg_bin
            self.calls += 1
            return audio_gen.atomic_write_wav(out_wav, _make_speech_like_signal(0.75))

    records = text_gen.build_template_records()[:2]
    audio_dir = tmp_path / "audio"
    backend = FakeTTSBackend()
    plans = audio_gen.build_generation_plan(
        text_records=records,
        voices=backend.default_voices(),
        augmentations=list(audio_gen.VALID_AUGMENTATIONS),
        voices_per_utterance=2,
        tts_backend=backend.name,
        audio_dir=audio_dir,
        hv2a_root=tmp_path,
        seed=42,
    )
    assert len(plans) == 2 * 2 * 4  # 16 clips across 4 base utterances

    durs = asyncio.run(
        audio_gen.execute_generation(
            plans=plans,
            backend=backend,
            audio_dir=audio_dir,
            seed=42,
            concurrency=2,
            ffmpeg_bin="ffmpeg",
        )
    )
    assert backend.calls == 4  # synthesized only once per (utterance, voice), reused across 4 augs!
    assert len(durs) == 16
    assert all(d > audio_gen.MIN_VALID_DURATION_S for d in durs.values())
    assert all(p.audio_abspath.exists() for p in plans)

    # Re-run must resume cleanly with ZERO new TTS calls
    backend.calls = 0
    durs_resume = asyncio.run(
        audio_gen.execute_generation(
            plans=plans,
            backend=backend,
            audio_dir=audio_dir,
            seed=42,
            concurrency=2,
            ffmpeg_bin="ffmpeg",
        )
    )
    assert backend.calls == 0
    assert len(durs_resume) == 16
