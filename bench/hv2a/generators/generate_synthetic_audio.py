#!/usr/bin/env python3
"""Generate Karta HV2A v0 synthetic Hinglish command audio clips (1,500+ clips).

Architecture & Features:
- Pluggable TTS backends:
  1. `edge-tts` (default): fast CPU-friendly multi-voice Indian neural TTS using
     diverse `hi-IN` and `en-IN` voices with speaking-rate & pitch diversity.
     Generated audio is strictly local synthetic eval data (never committed to Git;
     `redistributes_third_party_audio: false`).
  2. `indic-parler`: optional local AI4Bharat Indic-Parler-TTS (Rasa-based multi-speaker
     Indic voices) backend for GPU/PyTorch environments.
- Deterministic seeded audio augmentations (16 kHz, 16-bit mono PCM WAV):
  - `clean`: canonical 16 kHz mono PCM WAV
  - `ambient_noise`: deterministic Indian home/office room noise (50 Hz fan/AC hum +
    pink/brown room tone + subtle early-reflection room echo) at 10-18 dB SNR
  - `telegram_opus`: real Telegram voice-note codec round-trip (`libopus` VoIP 16-24 kbps
    OGG -> decoded 16 kHz mono PCM WAV)
  - `noisy_telegram`: ambient room noise + Telegram Opus round-trip (realistic worst case)
- Security & reliability:
  - Zero `shell=True` subprocesses; explicit argv lists with timeouts
  - Strict path-traversal validation (`validate_safe_subpath`)
  - Atomic writes (`.part`/`.tmp` -> `os.replace`) for WAVs, manifest JSONL, and stats JSON
  - Resume-on-rerun (skips already-valid WAVs > 0.2s with non-silent RMS)
  - Balanced stratified eval subset (default 128 clips = 32 matched base clips x 4 augmentations)

Outputs CC BY 4.0 manifests under `bench/hv2a/manifests/` and gitignored audio under
`bench/hv2a/audio/`.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import wave
from abc import ABC, abstractmethod
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

HV2A_ROOT = Path(__file__).resolve().parent.parent
MANIFESTS_DIR = HV2A_ROOT / "manifests"
AUDIO_DIR = HV2A_ROOT / "audio"

TARGET_SAMPLE_RATE = 16000
MIN_VALID_DURATION_S = 0.2
MIN_ACTIVE_RMS = 1e-5

VALID_AUGMENTATIONS: tuple[str, ...] = (
    "clean",
    "ambient_noise",
    "telegram_opus",
    "noisy_telegram",
)

# Verified live multi-voice Indian neural voice pool for edge-tts (hi-IN + en-IN).
DEFAULT_EDGE_VOICES: tuple[str, ...] = (
    "hi-IN-SwaraNeural",
    "hi-IN-MadhurNeural",
    "en-IN-NeerjaNeural",
    "en-IN-PrabhatNeural",
    "en-IN-NeerjaExpressiveNeural",
)

# Rasa-inspired speaker profiles for optional local AI4Bharat Indic-Parler-TTS backend.
INDIC_PARLER_RASA_VOICES: dict[str, str] = {
    "rasa-hi-rohit-neutral": "Rohit speaks in a clear, natural Indian Hindi-English tone at a moderate pace in a quiet room.",
    "rasa-hi-divya-clear": "Divya speaks clearly with a conversational Indian Hinglish accent and steady pacing.",
    "rasa-hi-aman-brisk": "Aman speaks briskly with crisp articulation and a warm North Indian voice.",
    "rasa-hi-rani-calm": "Rani speaks calmly and expressively in everyday Indian Hindi-English with minimal background noise.",
}

RATE_OPTIONS: tuple[str, ...] = ("-10%", "-5%", "+0%", "+5%", "+10%")
PITCH_OPTIONS: tuple[str, ...] = ("-3Hz", "-1Hz", "+0Hz", "+2Hz", "+4Hz")
OPUS_BITRATES_KBPS: tuple[int, ...] = (16, 20, 24)
SNR_DB_RANGE: tuple[float, float] = (10.0, 18.0)

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_VOICE_SLUG_RE = re.compile(r"[^a-z0-9]+")


def deterministic_seed(global_seed: int, key: str) -> int:
    """Derive a process-independent 64-bit deterministic seed via SHA-256."""
    digest = hashlib.sha256(f"{global_seed}:{key}".encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big")


def voice_to_slug(voice: str) -> str:
    """Convert a voice identifier into a short, safe filename slug."""
    cleaned = voice.lower().replace("neural", "")
    slug = _VOICE_SLUG_RE.sub("_", cleaned).strip("_")
    return slug or "voice"


def validate_safe_subpath(base_dir: Path, target_path: Path) -> Path:
    """Ensure `target_path` stays strictly inside `base_dir` (blocks path traversal)."""
    base_resolved = base_dir.resolve()
    target_resolved = target_path.resolve()
    if not target_resolved.is_relative_to(base_resolved):
        raise ValueError(f"Path traversal blocked: {target_path} escapes {base_dir}")
    return target_resolved


def atomic_write_text(path: Path, content: str) -> None:
    """Atomically write UTF-8 text via a same-directory temp file and `os.replace`."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def atomic_write_wav(path: Path, samples_f32: np.ndarray, sample_rate: int = TARGET_SAMPLE_RATE) -> float:
    """Atomically write a canonical 16-bit mono PCM WAV file and return its duration in seconds."""
    if samples_f32.ndim != 1 or samples_f32.size == 0:
        raise ValueError("Audio samples must be a non-empty 1D array.")
    clipped = np.clip(samples_f32.astype(np.float64), -1.0, 1.0)
    pcm16 = np.round(clipped * 32767.0).astype("<i2")

    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".part")
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as raw_f:
            with wave.open(raw_f, "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(sample_rate)
                wf.writeframes(pcm16.tobytes())
            raw_f.flush()
            os.fsync(raw_f.fileno())
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return float(pcm16.size) / float(sample_rate)


def read_and_validate_wav(
    path: Path,
    expected_sr: int = TARGET_SAMPLE_RATE,
    min_duration_s: float = MIN_VALID_DURATION_S,
) -> tuple[np.ndarray, float] | None:
    """Read a WAV file and verify 16 kHz mono 16-bit PCM, >0.2s duration, and non-silence."""
    if not path.exists() or not path.is_file() or path.stat().st_size <= 44:
        return None
    try:
        with wave.open(str(path), "rb") as wf:
            if wf.getnchannels() != 1 or wf.getsampwidth() != 2 or wf.getframerate() != expected_sr:
                return None
            nframes = wf.getnframes()
            duration_s = float(nframes) / float(expected_sr)
            if duration_s <= min_duration_s:
                return None
            raw = wf.readframes(nframes)
    except (wave.Error, OSError, EOFError):
        return None

    samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if samples.size == 0:
        return None
    rms = float(np.sqrt(np.mean(samples.astype(np.float64) ** 2)))
    if not math.isfinite(rms) or rms < MIN_ACTIVE_RMS:
        return None
    return samples, duration_s


def compute_active_rms(samples: np.ndarray, floor_db: float = -40.0) -> float:
    """Compute RMS over active speech samples (ignoring leading/trailing silence)."""
    arr = np.asarray(samples, dtype=np.float64)
    if arr.size == 0:
        return 0.0
    peak = float(np.max(np.abs(arr)))
    if peak <= 1e-9:
        return 0.0
    threshold = peak * (10.0 ** (floor_db / 20.0))
    active = arr[np.abs(arr) >= threshold]
    target = active if active.size >= max(16, arr.size // 20) else arr
    return float(np.sqrt(np.mean(target**2)))


def _spectral_shaped_noise(n_samples: int, sample_rate: int, exponent: float, rng: np.random.Generator) -> np.ndarray:
    """Generate unit-RMS 1/f^exponent colored noise deterministically via FFT shaping."""
    white = rng.standard_normal(n_samples)
    spec = np.fft.rfft(white)
    freqs = np.fft.rfftfreq(n_samples, d=1.0 / float(sample_rate))
    scale = np.zeros_like(freqs)
    nonzero = freqs > 0.0
    scale[nonzero] = freqs[nonzero] ** (-exponent)
    shaped = np.fft.irfft(spec * scale, n=n_samples)
    shaped = shaped - float(np.mean(shaped))
    rms = float(np.sqrt(np.mean(shaped**2)))
    return (shaped / max(rms, 1e-12)).astype(np.float64)


def _bandpass_sos(samples: np.ndarray, low_hz: float, high_hz: float, sample_rate: int) -> np.ndarray:
    """Zero-dependency fallback or scipy Butterworth bandpass filter."""
    try:
        from scipy import signal

        sos = signal.butter(3, [low_hz, high_hz], btype="bandpass", fs=sample_rate, output="sos")
        return np.asarray(signal.sosfilt(sos, samples), dtype=np.float64)
    except ImportError:
        spec = np.fft.rfft(samples)
        freqs = np.fft.rfftfreq(samples.size, d=1.0 / float(sample_rate))
        mask = (freqs >= low_hz) & (freqs <= high_hz)
        return np.fft.irfft(spec * mask, n=samples.size).astype(np.float64)


def synthesize_indian_room_noise(
    n_samples: int,
    sample_rate: int,
    rng: np.random.Generator,
) -> np.ndarray:
    """Synthesize deterministic Indian home/office ambient noise (unit RMS).

    Combines:
    1. Pink (1/f) + Brown (1/f^2) broadband room floor
    2. 50 Hz Indian AC mains / ceiling fan hum + harmonics with blade-pass AM
    3. Band-limited fan airflow whoosh (140-850 Hz) + subtle distant room murmur
    """
    t = np.arange(n_samples, dtype=np.float64) / float(sample_rate)

    pink = _spectral_shaped_noise(n_samples, sample_rate, exponent=0.5, rng=rng)
    brown = _spectral_shaped_noise(n_samples, sample_rate, exponent=1.0, rng=rng)
    room_floor = 0.65 * pink + 0.35 * brown
    room_floor /= max(float(np.sqrt(np.mean(room_floor**2))), 1e-12)

    # 50 Hz mains + ceiling fan harmonics with subtle blade-pass amplitude modulation
    p1, p2, p3, pm = rng.uniform(0.0, 2.0 * math.pi, size=4)
    blade_hz = float(rng.uniform(3.5, 5.5))
    envelope = 1.0 + 0.25 * np.sin(2.0 * math.pi * blade_hz * t + pm)
    hum = (
        0.55 * np.sin(2.0 * math.pi * 50.0 * t + p1)
        + 0.30 * np.sin(2.0 * math.pi * 100.0 * t + p2)
        + 0.15 * np.sin(2.0 * math.pi * 150.0 * t + p3)
    ) * envelope
    hum /= max(float(np.sqrt(np.mean(hum**2))), 1e-12)

    airflow = _bandpass_sos(rng.standard_normal(n_samples), 140.0, 850.0, sample_rate)
    airflow /= max(float(np.sqrt(np.mean(airflow**2))), 1e-12)

    murmur_env = 0.6 + 0.4 * np.sin(2.0 * math.pi * float(rng.uniform(0.4, 1.2)) * t + float(rng.uniform(0, 6.28)))
    murmur = _bandpass_sos(rng.standard_normal(n_samples), 90.0, 420.0, sample_rate) * murmur_env
    murmur /= max(float(np.sqrt(np.mean(murmur**2))), 1e-12)

    combined = 0.50 * room_floor + 0.22 * hum + 0.18 * airflow + 0.10 * murmur
    combined = combined - float(np.mean(combined))
    rms = float(np.sqrt(np.mean(combined**2)))
    return (combined / max(rms, 1e-12)).astype(np.float64)


def apply_subtle_room_echo(
    samples: np.ndarray,
    sample_rate: int,
    rng: np.random.Generator,
) -> np.ndarray:
    """Apply subtle deterministic early reflections typical of an indoor Indian concrete room."""
    arr = np.asarray(samples, dtype=np.float64)
    rir_len = int(round(0.068 * sample_rate))
    rir = np.zeros(rir_len, dtype=np.float64)
    rir[0] = 1.0

    tap_windows_ms = ((10.0, 19.0), (21.0, 32.0), (34.0, 46.0), (48.0, 63.0))
    tap_gains = (0.16, 0.10, 0.06, 0.03)
    for (lo_ms, hi_ms), base_gain in zip(tap_windows_ms, tap_gains):
        delay = int(round(float(rng.uniform(lo_ms, hi_ms)) * sample_rate / 1000.0))
        if 0 < delay < rir_len:
            sign = -1.0 if float(rng.random()) < 0.5 else 1.0
            rir[delay] += sign * base_gain * float(rng.uniform(0.85, 1.15))

    # Mild low-pass absorption on the reflection tail
    try:
        from scipy import signal

        sos = signal.butter(2, 3200.0, btype="lowpass", fs=sample_rate, output="sos")
        tail = signal.sosfilt(sos, rir[1:])
        rir_damped = np.concatenate(([1.0], tail))
        wet = signal.fftconvolve(arr, rir_damped, mode="full")[: arr.size]
    except ImportError:
        wet = np.convolve(arr, rir, mode="full")[: arr.size]

    # Normalize energy so room echo does not inflate RMS
    in_rms = compute_active_rms(arr)
    out_rms = compute_active_rms(wet)
    if in_rms > 1e-9 and out_rms > 1e-9:
        wet = wet * (in_rms / out_rms)
    return wet.astype(np.float64)


def apply_ambient_noise(
    samples: np.ndarray,
    sample_rate: int,
    snr_db: float,
    rng: np.random.Generator,
) -> np.ndarray:
    """Mix subtle room echo and calibrated Indian home/office ambient noise at target SNR (dB)."""
    reverb_speech = apply_subtle_room_echo(samples, sample_rate, rng)
    speech_rms = compute_active_rms(reverb_speech)
    if speech_rms <= 1e-9:
        return np.asarray(samples, dtype=np.float32)

    noise = synthesize_indian_room_noise(reverb_speech.size, sample_rate, rng)
    noise_gain = speech_rms / (10.0 ** (snr_db / 20.0))
    mixed = reverb_speech + noise_gain * noise

    peak = float(np.max(np.abs(mixed)))
    if peak > 0.96:
        mixed = mixed * (0.96 / peak)
    return mixed.astype(np.float32)


def run_ffmpeg(argv: list[str], timeout_s: int = 30) -> None:
    """Execute ffmpeg safely without a shell (`shell=False`) and raise on failure."""
    proc = subprocess.run(
        argv,
        shell=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout_s,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg failed (rc={proc.returncode}): {err}")


def apply_telegram_opus_roundtrip(
    in_wav: Path,
    out_wav: Path,
    bitrate_kbps: int,
    ffmpeg_bin: str = "ffmpeg",
) -> float:
    """Run a real Telegram voice-note OGG/Opus VoIP codec round-trip -> 16 kHz mono WAV."""
    if not isinstance(bitrate_kbps, int) or not (8 <= bitrate_kbps <= 128):
        raise ValueError(f"Invalid Opus bitrate: {bitrate_kbps}")

    out_wav.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=str(out_wav.parent), prefix=".opus_rt_") as tmp_dir:
        tmp_root = Path(tmp_dir)
        tmp_ogg = tmp_root / "voice_note.ogg"
        tmp_wav_part = tmp_root / "decoded.wav"

        run_ffmpeg(
            [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(in_wav),
                "-c:a",
                "libopus",
                "-b:a",
                f"{bitrate_kbps}k",
                "-vbr",
                "on",
                "-application",
                "voip",
                "-ac",
                "1",
                "-f",
                "ogg",
                str(tmp_ogg),
            ]
        )
        if not tmp_ogg.exists() or tmp_ogg.stat().st_size == 0:
            raise RuntimeError(f"Opus encode produced empty output for {in_wav}")

        run_ffmpeg(
            [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(tmp_ogg),
                "-ar",
                str(TARGET_SAMPLE_RATE),
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                "-f",
                "wav",
                str(tmp_wav_part),
            ]
        )
        validated = read_and_validate_wav(tmp_wav_part)
        if validated is None:
            raise RuntimeError(f"Decoded Opus WAV failed validation for {out_wav.name}")
        _, duration_s = validated
        os.replace(tmp_wav_part, out_wav)
        return duration_s


class TTSBackend(ABC):
    """Abstract base class for pluggable Hinglish/Indic TTS backends."""

    name: str
    license_note: str
    redistributes_third_party_audio: bool = False

    @abstractmethod
    def default_voices(self) -> list[str]:
        ...

    @abstractmethod
    async def resolve_voices(self, requested: list[str] | None) -> list[str]:
        ...

    @abstractmethod
    async def synthesize_to_wav(
        self,
        text: str,
        voice: str,
        rate: str,
        pitch: str,
        out_wav: Path,
        ffmpeg_bin: str = "ffmpeg",
    ) -> float:
        ...


class EdgeTTSBackend(TTSBackend):
    """Fast multi-voice Indian neural TTS backend powered by `edge-tts`."""

    name = "edge-tts"
    license_note = (
        "Synthetic evaluation audio generated locally via Microsoft Edge neural TTS "
        "(hi-IN / en-IN voices). Strictly local non-redistributed benchmark data; "
        "never committed to Git (redistributes_third_party_audio=false)."
    )
    redistributes_third_party_audio = False

    def default_voices(self) -> list[str]:
        return list(DEFAULT_EDGE_VOICES)

    async def list_indian_voices(self) -> list[dict[str, str]]:
        import edge_tts

        voices = await edge_tts.list_voices()
        indian = [
            {
                "ShortName": v.get("ShortName", ""),
                "Locale": v.get("Locale", ""),
                "Gender": v.get("Gender", ""),
            }
            for v in voices
            if str(v.get("Locale", "")).startswith(("hi-IN", "en-IN"))
        ]
        indian.sort(key=lambda x: (0 if x["Locale"] == "hi-IN" else 1, x["ShortName"]))
        return indian

    async def resolve_voices(self, requested: list[str] | None) -> list[str]:
        available_info = await self.list_indian_voices()
        available_names = {v["ShortName"] for v in available_info}
        if requested:
            chosen = [v for v in requested if v in available_names]
            if not chosen:
                raise RuntimeError(
                    f"None of the requested edge-tts voices {requested} are available. "
                    f"Available Indian voices: {sorted(available_names)}"
                )
            return chosen

        # Prefer curated diverse hi-IN + en-IN pool, preserving deterministic ordering
        chosen = [v for v in DEFAULT_EDGE_VOICES if v in available_names]
        # Append any newly available hi-IN / en-IN voices up to 6 total for diversity
        for info in available_info:
            sn = info["ShortName"]
            if sn not in chosen and len(chosen) < 6:
                chosen.append(sn)
        if not chosen:
            raise RuntimeError("No hi-IN or en-IN voices returned by edge-tts.")
        return chosen

    async def synthesize_to_wav(
        self,
        text: str,
        voice: str,
        rate: str,
        pitch: str,
        out_wav: Path,
        ffmpeg_bin: str = "ffmpeg",
    ) -> float:
        import edge_tts

        out_wav.parent.mkdir(parents=True, exist_ok=True)
        last_err: Exception | None = None

        for attempt in range(4):
            try:
                with tempfile.TemporaryDirectory(dir=str(out_wav.parent), prefix=".edge_tts_") as tmp_dir:
                    tmp_root = Path(tmp_dir)
                    tmp_mp3 = tmp_root / "tts.mp3"
                    tmp_wav_part = tmp_root / "tts_16k.wav"

                    # Fallback to neutral pitch on final retry if a voice rejects custom pitch
                    use_pitch = "+0Hz" if attempt >= 2 else pitch
                    comm = edge_tts.Communicate(text=text, voice=voice, rate=rate, pitch=use_pitch)
                    await comm.save(str(tmp_mp3))
                    if not tmp_mp3.exists() or tmp_mp3.stat().st_size == 0:
                        raise RuntimeError(f"edge-tts produced empty MP3 for voice={voice}")

                    await asyncio.to_thread(
                        run_ffmpeg,
                        [
                            ffmpeg_bin,
                            "-y",
                            "-hide_banner",
                            "-loglevel",
                            "error",
                            "-i",
                            str(tmp_mp3),
                            "-ar",
                            str(TARGET_SAMPLE_RATE),
                            "-ac",
                            "1",
                            "-c:a",
                            "pcm_s16le",
                            "-f",
                            "wav",
                            str(tmp_wav_part),
                        ],
                    )
                    validated = read_and_validate_wav(tmp_wav_part)
                    if validated is None:
                        raise RuntimeError(f"Synthesized WAV failed validation for {out_wav.name}")
                    _, duration_s = validated
                    os.replace(tmp_wav_part, out_wav)
                    return duration_s
            except Exception as exc:  # noqa: BLE001
                last_err = exc
                if attempt < 3:
                    await asyncio.sleep(1.5 * (2**attempt))

        raise RuntimeError(f"edge-tts failed after 4 attempts (voice={voice}, text={text!r}): {last_err}")


class IndicParlerTTSBackend(TTSBackend):
    """Optional local AI4Bharat Indic-Parler-TTS (Rasa multi-speaker Indic voices) backend.

    Requires PyTorch (CUDA/CPU) + `parler_tts` + `transformers` and Hugging Face model
    `ai4bharat/indic-parler-tts`. Check the upstream Hugging Face model card license
    before distributing generated weights or derived corpora.
    """

    name = "indic-parler"
    model_id = "ai4bharat/indic-parler-tts"
    license_note = (
        "Local AI4Bharat Indic-Parler-TTS (Rasa-based multi-speaker voices; code Apache-2.0, "
        "verify upstream ai4bharat/indic-parler-tts model card terms). Audio is local-only and "
        "never committed to Git (redistributes_third_party_audio=false)."
    )
    redistributes_third_party_audio = False

    def __init__(self) -> None:
        self._model: Any = None
        self._tokenizer: Any = None
        self._desc_tokenizer: Any = None
        self._device: str = "cpu"

    def default_voices(self) -> list[str]:
        return list(INDIC_PARLER_RASA_VOICES.keys())

    async def resolve_voices(self, requested: list[str] | None) -> list[str]:
        if requested:
            valid = [v for v in requested if v in INDIC_PARLER_RASA_VOICES]
            if not valid:
                raise RuntimeError(
                    f"Unknown indic-parler voices {requested}. Supported Rasa profiles: "
                    f"{sorted(INDIC_PARLER_RASA_VOICES)}"
                )
            return valid
        return self.default_voices()

    def _ensure_loaded(self) -> None:
        if self._model is not None:
            return
        try:
            import torch
            from parler_tts import ParlerTTSForConditionalGeneration
            from transformers import AutoTokenizer
        except ImportError as exc:
            raise RuntimeError(
                "Indic-Parler-TTS backend requires `torch`, `transformers`, and `parler-tts` "
                "(recommended with a CUDA GPU). Install them or run with `--backend edge-tts` "
                "for fast CPU generation."
            ) from exc

        self._device = "cuda:0" if torch.cuda.is_available() else "cpu"
        self._model = ParlerTTSForConditionalGeneration.from_pretrained(self.model_id).to(self._device)
        self._tokenizer = AutoTokenizer.from_pretrained(self.model_id)
        self._desc_tokenizer = AutoTokenizer.from_pretrained(self._model.config.text_encoder._name_or_path)

    async def synthesize_to_wav(
        self,
        text: str,
        voice: str,
        rate: str,
        pitch: str,
        out_wav: Path,
        ffmpeg_bin: str = "ffmpeg",
    ) -> float:
        del rate, pitch  # Controlled via Rasa speaker description prompt
        return await asyncio.to_thread(self._synthesize_sync, text, voice, out_wav, ffmpeg_bin)

    def _synthesize_sync(self, text: str, voice: str, out_wav: Path, ffmpeg_bin: str) -> float:
        import torch

        self._ensure_loaded()
        description = INDIC_PARLER_RASA_VOICES.get(voice, next(iter(INDIC_PARLER_RASA_VOICES.values())))
        desc_ids = self._desc_tokenizer(description, return_tensors="pt").to(self._device)
        prompt_ids = self._tokenizer(text, return_tensors="pt").to(self._device)

        with torch.no_grad():
            generation = self._model.generate(
                input_ids=desc_ids.input_ids,
                attention_mask=desc_ids.attention_mask,
                prompt_input_ids=prompt_ids.input_ids,
                prompt_attention_mask=prompt_ids.attention_mask,
            )
        audio_arr = generation.cpu().numpy().squeeze().astype(np.float32)
        native_sr = int(self._model.config.sampling_rate)

        if native_sr == TARGET_SAMPLE_RATE:
            return atomic_write_wav(out_wav, audio_arr, TARGET_SAMPLE_RATE)

        with tempfile.TemporaryDirectory(dir=str(out_wav.parent), prefix=".parler_") as tmp_dir:
            tmp_native = Path(tmp_dir) / "native.wav"
            tmp_16k = Path(tmp_dir) / "resampled.wav"
            atomic_write_wav(tmp_native, audio_arr, native_sr)
            run_ffmpeg(
                [
                    ffmpeg_bin,
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-i",
                    str(tmp_native),
                    "-ar",
                    str(TARGET_SAMPLE_RATE),
                    "-ac",
                    "1",
                    "-c:a",
                    "pcm_s16le",
                    "-f",
                    "wav",
                    str(tmp_16k),
                ]
            )
            validated = read_and_validate_wav(tmp_16k)
            if validated is None:
                raise RuntimeError(f"Indic-Parler WAV failed validation for {out_wav.name}")
            _, duration_s = validated
            os.replace(tmp_16k, out_wav)
            return duration_s


def get_backend(name: str) -> TTSBackend:
    if name == "edge-tts":
        return EdgeTTSBackend()
    if name == "indic-parler":
        return IndicParlerTTSBackend()
    raise ValueError(f"Unsupported backend {name!r}. Choose 'edge-tts' or 'indic-parler'.")


@dataclass(frozen=True)
class BaseUtterancePlan:
    base_key: str
    source_text_id: str
    text_hinglish: str
    text_devanagari_mix: str
    tts_input_text: str
    voice: str
    voice_slug: str
    tts_backend: str
    rate: str
    pitch: str
    intent: str
    category: str
    task_type: str
    expected_tier: str
    requires_handover: str | None


@dataclass(frozen=True)
class ClipPlan:
    clip_id: str
    base: BaseUtterancePlan
    augmentation: str
    snr_db: float | None
    opus_bitrate_kbps: int | None
    codec: str
    audio_relpath: str
    audio_abspath: Path


def load_text_manifest(path: Path) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            records.append(json.loads(line))
    if not records:
        raise ValueError(f"Text manifest {path} is empty.")
    return records


def _choose_voices_for_utterance(
    utt_idx: int,
    voices: list[str],
    voices_per_utterance: int,
) -> list[str]:
    """Deterministically assign diverse voices (pairing hi-IN + en-IN when available)."""
    k = min(voices_per_utterance, len(voices))
    hi_voices = [v for v in voices if v.startswith(("hi-IN", "rasa-hi"))]
    en_voices = [v for v in voices if v not in hi_voices]

    selected: list[str] = []
    if k >= 2 and hi_voices and en_voices:
        selected.append(hi_voices[utt_idx % len(hi_voices)])
        selected.append(en_voices[utt_idx % len(en_voices)])

    cursor = utt_idx
    while len(selected) < k:
        cand = voices[cursor % len(voices)]
        if cand not in selected:
            selected.append(cand)
        cursor += 1
    return selected


def build_generation_plan(
    text_records: list[dict[str, Any]],
    voices: list[str],
    augmentations: list[str],
    voices_per_utterance: int,
    tts_backend: str,
    audio_dir: Path,
    hv2a_root: Path,
    seed: int,
    limit: int | None = None,
) -> list[ClipPlan]:
    """Deterministically expand text intents into voice x augmentation clip plans."""
    if not voices:
        raise ValueError("Voice list cannot be empty.")
    for aug in augmentations:
        if aug not in VALID_AUGMENTATIONS:
            raise ValueError(f"Unknown augmentation {aug!r}. Allowed: {VALID_AUGMENTATIONS}")

    plans: list[ClipPlan] = []
    for utt_idx, rec in enumerate(text_records):
        source_id = str(rec["id"])
        if not _SAFE_ID_RE.match(source_id):
            raise ValueError(f"Unsafe source_text_id {source_id!r}")

        assigned_voices = _choose_voices_for_utterance(utt_idx, voices, voices_per_utterance)
        for voice in assigned_voices:
            v_slug = voice_to_slug(voice)
            base_key = f"{source_id}__{v_slug}"
            base_rng = np.random.default_rng(deterministic_seed(seed, f"base:{base_key}"))

            rate = RATE_OPTIONS[int(base_rng.integers(0, len(RATE_OPTIONS)))]
            # Keep expressive voices at +0Hz pitch to avoid synthesis rejection
            if "expressive" in voice.lower():
                pitch = "+0Hz"
            else:
                pitch = PITCH_OPTIONS[int(base_rng.integers(0, len(PITCH_OPTIONS)))]

            # hi-IN neural voices pronounce Devanagari-mixed Hinglish most naturally;
            # en-IN neural voices pronounce Romanized Hinglish cleanly.
            if voice.startswith("hi-IN") or voice.startswith("rasa-hi"):
                tts_text = str(rec["utterance_devanagari_mix"])
            else:
                tts_text = str(rec["utterance_hinglish"])

            base = BaseUtterancePlan(
                base_key=base_key,
                source_text_id=source_id,
                text_hinglish=str(rec["utterance_hinglish"]),
                text_devanagari_mix=str(rec["utterance_devanagari_mix"]),
                tts_input_text=tts_text,
                voice=voice,
                voice_slug=v_slug,
                tts_backend=tts_backend,
                rate=rate,
                pitch=pitch,
                intent=str(rec["intent"]),
                category=str(rec["category"]),
                task_type=str(rec["task_type"]),
                expected_tier=str(rec["expected_tier"]),
                requires_handover=rec.get("requires_handover"),
            )

            for aug in augmentations:
                clip_id = f"{base_key}__{aug}"
                if not _SAFE_ID_RE.match(clip_id):
                    raise ValueError(f"Unsafe clip_id {clip_id!r}")

                aug_rng = np.random.default_rng(deterministic_seed(seed, f"aug:{clip_id}"))
                snr_db: float | None = None
                opus_kbps: int | None = None
                codec = "pcm_s16le"

                if aug in ("ambient_noise", "noisy_telegram"):
                    snr_db = round(float(aug_rng.uniform(SNR_DB_RANGE[0], SNR_DB_RANGE[1])), 1)
                if aug in ("telegram_opus", "noisy_telegram"):
                    opus_kbps = int(OPUS_BITRATES_KBPS[int(aug_rng.integers(0, len(OPUS_BITRATES_KBPS)))])
                    codec = f"libopus_{opus_kbps}k_voip_roundtrip"

                target_abs = validate_safe_subpath(audio_dir, audio_dir / aug / f"{clip_id}.wav")
                try:
                    rel_posix = target_abs.relative_to(hv2a_root.resolve()).as_posix()
                except ValueError:
                    rel_posix = Path("audio", aug, f"{clip_id}.wav").as_posix()

                plans.append(
                    ClipPlan(
                        clip_id=clip_id,
                        base=base,
                        augmentation=aug,
                        snr_db=snr_db,
                        opus_bitrate_kbps=opus_kbps,
                        codec=codec,
                        audio_relpath=rel_posix,
                        audio_abspath=target_abs,
                    )
                )
                if limit is not None and len(plans) >= limit:
                    return plans

    return plans


def select_stratified_eval_subset(
    manifest_rows: list[dict[str, Any]],
    target_size: int = 128,
    seed: int = 42,
) -> set[str]:
    """Select a balanced, controlled eval subset covering all augmentations, voices & categories.

    Groups clips by `base_key = (source_text_id, voice)` so matched 4-way augmentation
    groups (`clean`, `ambient_noise`, `telegram_opus`, `noisy_telegram`) are selected
    together whenever available, enabling exact apples-to-apples degradation measurement
    by `asr-bench`.
    """
    if not manifest_rows or target_size <= 0:
        return set()
    if len(manifest_rows) <= target_size:
        return {str(r["clip_id"]) for r in manifest_rows}

    groups: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for row in manifest_rows:
        groups[(str(row["source_text_id"]), str(row["voice"]))].append(row)

    # Sort groups deterministically by (category, voice, source_text_id)
    aug_count_mode = max(len(v) for v in groups.values())
    target_groups = max(1, target_size // max(aug_count_mode, 1))

    # Bucket groups by (category, voice) for balanced round-robin selection
    strata: dict[tuple[str, str], list[tuple[str, str]]] = defaultdict(list)
    for gkey, grows in sorted(groups.items()):
        cat = str(grows[0]["category"])
        voice = str(grows[0]["voice"])
        strata[(cat, voice)].append(gkey)

    # Deterministically shuffle within each stratum so utterances aren't all from one portal
    rng = np.random.default_rng(deterministic_seed(seed, "stratified_eval_subset"))
    for skey in sorted(strata.keys()):
        items = strata[skey]
        perm = rng.permutation(len(items))
        strata[skey] = [items[int(i)] for i in perm]

    # Round-robin across categories first, rotating voices within each category
    categories = sorted({cat for cat, _ in strata})
    voices_all = sorted({voice for _, voice in strata})
    cat_voice_order: list[tuple[str, str]] = []
    max_v = len(voices_all)
    for v_offset in range(max_v):
        for c_idx, cat in enumerate(categories):
            voice = voices_all[(c_idx + v_offset) % max_v]
            if (cat, voice) in strata:
                cat_voice_order.append((cat, voice))

    chosen_clip_ids: set[str] = set()
    chosen_groups = 0
    cursors: dict[tuple[str, str], int] = {k: 0 for k in cat_voice_order}
    active_keys = list(cat_voice_order)

    while chosen_groups < target_groups and active_keys:
        progressed = False
        for skey in list(active_keys):
            idx = cursors[skey]
            if idx < len(strata[skey]):
                gkey = strata[skey][idx]
                cursors[skey] = idx + 1
                for row in groups[gkey]:
                    chosen_clip_ids.add(str(row["clip_id"]))
                chosen_groups += 1
                progressed = True
                if chosen_groups >= target_groups:
                    break
            else:
                active_keys.remove(skey)
        if not progressed:
            break

    return chosen_clip_ids


def clip_plan_to_manifest_row(plan: ClipPlan, duration_s: float, eval_subset: bool = False) -> dict[str, Any]:
    return {
        "clip_id": plan.clip_id,
        "source_text_id": plan.base.source_text_id,
        "audio_relpath": plan.audio_relpath,
        "text_hinglish": plan.base.text_hinglish,
        "text_devanagari_mix": plan.base.text_devanagari_mix,
        "voice": plan.base.voice,
        "tts_backend": plan.base.tts_backend,
        "augmentation": plan.augmentation,
        "snr_db": plan.snr_db,
        "codec": plan.codec,
        "rate": plan.base.rate,
        "pitch": plan.base.pitch,
        "duration_s": round(float(duration_s), 3),
        "sample_rate_hz": TARGET_SAMPLE_RATE,
        "intent": plan.base.intent,
        "category": plan.base.category,
        "task_type": plan.base.task_type,
        "expected_tier": plan.base.expected_tier,
        "requires_handover": plan.base.requires_handover,
        "eval_subset": eval_subset,
    }


def compute_audio_stats(
    rows: list[dict[str, Any]],
    backend: TTSBackend,
    seed: int,
    dry_run: bool,
) -> dict[str, Any]:
    durations = [float(r["duration_s"]) for r in rows]
    total_dur = sum(durations)
    eval_rows = [r for r in rows if r.get("eval_subset")]
    return {
        "schema_version": "hv2a_audio_v0",
        "license": "CC BY 4.0 (manifest & metadata); synthetic audio is local-only eval data",
        "redistributes_third_party_audio": backend.redistributes_third_party_audio,
        "tts_backend": backend.name,
        "tts_license_note": backend.license_note,
        "audio_relpath_base": "bench/hv2a",
        "sample_rate_hz": TARGET_SAMPLE_RATE,
        "seed": seed,
        "dry_run": dry_run,
        "total_clips": len(rows),
        "unique_source_texts": len({r["source_text_id"] for r in rows}),
        "total_duration_s": round(total_dur, 2),
        "total_duration_min": round(total_dur / 60.0, 2),
        "min_duration_s": round(min(durations), 3) if durations else 0.0,
        "mean_duration_s": round(total_dur / len(durations), 3) if durations else 0.0,
        "max_duration_s": round(max(durations), 3) if durations else 0.0,
        "by_augmentation": dict(Counter(r["augmentation"] for r in rows)),
        "by_voice": dict(Counter(r["voice"] for r in rows)),
        "by_category": dict(Counter(r["category"] for r in rows)),
        "by_intent": dict(Counter(r["intent"] for r in rows)),
        "by_task_type": dict(Counter(r["task_type"] for r in rows)),
        "by_expected_tier": dict(Counter(r["expected_tier"] for r in rows)),
        "by_codec": dict(Counter(r["codec"] for r in rows)),
        "stratified_eval_subset": {
            "count": len(eval_rows),
            "by_augmentation": dict(Counter(r["augmentation"] for r in eval_rows)),
            "by_voice": dict(Counter(r["voice"] for r in eval_rows)),
            "by_category": dict(Counter(r["category"] for r in eval_rows)),
            "clip_ids": [r["clip_id"] for r in eval_rows],
        },
    }


def _generate_augmentations_for_group_sync(
    clean_wav: Path,
    clean_samples: np.ndarray,
    group_plans: list[ClipPlan],
    seed: int,
    ffmpeg_bin: str,
) -> dict[str, float]:
    """Generate missing augmented WAV variants for one clean base clip (runs in worker thread)."""
    durations: dict[str, float] = {}
    for plan in group_plans:
        if plan.augmentation == "clean":
            continue

        existing = read_and_validate_wav(plan.audio_abspath)
        if existing is not None:
            durations[plan.clip_id] = existing[1]
            continue

        aug_rng = np.random.default_rng(deterministic_seed(seed, f"dsp:{plan.clip_id}"))
        if plan.augmentation == "ambient_noise":
            assert plan.snr_db is not None
            noisy = apply_ambient_noise(clean_samples, TARGET_SAMPLE_RATE, plan.snr_db, aug_rng)
            dur = atomic_write_wav(plan.audio_abspath, noisy, TARGET_SAMPLE_RATE)
            if dur <= MIN_VALID_DURATION_S:
                raise RuntimeError(f"Augmented clip too short: {plan.clip_id} ({dur:.3f}s)")
            durations[plan.clip_id] = dur
        elif plan.augmentation == "telegram_opus":
            assert plan.opus_bitrate_kbps is not None
            dur = apply_telegram_opus_roundtrip(clean_wav, plan.audio_abspath, plan.opus_bitrate_kbps, ffmpeg_bin)
            durations[plan.clip_id] = dur
        elif plan.augmentation == "noisy_telegram":
            assert plan.snr_db is not None and plan.opus_bitrate_kbps is not None
            noisy = apply_ambient_noise(clean_samples, TARGET_SAMPLE_RATE, plan.snr_db, aug_rng)
            plan.audio_abspath.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=str(plan.audio_abspath.parent), prefix=".noisy_tg_") as tmp_dir:
                tmp_noisy_wav = Path(tmp_dir) / "noisy.wav"
                atomic_write_wav(tmp_noisy_wav, noisy, TARGET_SAMPLE_RATE)
                dur = apply_telegram_opus_roundtrip(
                    tmp_noisy_wav, plan.audio_abspath, plan.opus_bitrate_kbps, ffmpeg_bin
                )
            durations[plan.clip_id] = dur
        else:
            raise ValueError(f"Unsupported augmentation: {plan.augmentation}")
    return durations


def _load_cached_group_durations(group_plans: list[ClipPlan]) -> dict[str, float] | None:
    cached_durs: dict[str, float] = {}
    for p in group_plans:
        res = read_and_validate_wav(p.audio_abspath)
        if res is None:
            return None
        cached_durs[p.clip_id] = res[1]
    return cached_durs


async def execute_generation(
    plans: list[ClipPlan],
    backend: TTSBackend,
    audio_dir: Path,
    seed: int,
    concurrency: int,
    ffmpeg_bin: str,
) -> dict[str, float]:
    """Execute TTS synthesis + deterministic augmentations with bounded concurrency and resume."""
    # Group clip plans by base_key so each (utterance, voice) runs TTS only once!
    by_base: dict[str, list[ClipPlan]] = defaultdict(list)
    for plan in plans:
        by_base[plan.base.base_key].append(plan)

    tts_sem = asyncio.Semaphore(max(1, concurrency))
    dsp_sem = asyncio.Semaphore(max(2, min(8, concurrency + 2)))
    durations: dict[str, float] = {}
    completed_groups = 0
    total_groups = len(by_base)

    async def process_group(base_key: str, group_plans: list[ClipPlan]) -> None:
        nonlocal completed_groups
        base = group_plans[0].base

        cached_durs = _load_cached_group_durations(group_plans)
        if cached_durs is not None:
            durations.update(cached_durs)
            completed_groups += 1
            return

        # Determine clean base WAV path (persisted if 'clean' is requested, else temp)
        clean_plan = next((p for p in group_plans if p.augmentation == "clean"), None)
        if clean_plan is not None:
            clean_wav = clean_plan.audio_abspath
            cleanup_clean = False
        else:
            clean_wav = validate_safe_subpath(audio_dir, audio_dir / "_tmp_clean" / f"{base_key}__clean.wav")
            cleanup_clean = True

        try:
            existing_clean = read_and_validate_wav(clean_wav)
            if existing_clean is not None:
                clean_samples, clean_dur = existing_clean
            else:
                async with tts_sem:
                    clean_dur = await backend.synthesize_to_wav(
                        text=base.tts_input_text,
                        voice=base.voice,
                        rate=base.rate,
                        pitch=base.pitch,
                        out_wav=clean_wav,
                        ffmpeg_bin=ffmpeg_bin,
                    )
                validated = read_and_validate_wav(clean_wav)
                if validated is None:
                    raise RuntimeError(f"Clean WAV failed post-synthesis validation: {clean_wav}")
                clean_samples, clean_dur = validated

            if clean_plan is not None:
                durations[clean_plan.clip_id] = clean_dur

            if any(p.augmentation != "clean" for p in group_plans):
                async with dsp_sem:
                    aug_durs = await asyncio.to_thread(
                        _generate_augmentations_for_group_sync,
                        clean_wav,
                        clean_samples,
                        group_plans,
                        seed,
                        ffmpeg_bin,
                    )
                durations.update(aug_durs)
        finally:
            if cleanup_clean:
                clean_wav.unlink(missing_ok=True)

        completed_groups += 1
        if completed_groups % 25 == 0 or completed_groups == total_groups:
            print(
                f"[synth-audio] progress: {completed_groups}/{total_groups} base utterances "
                f"({len(durations)}/{len(plans)} clips ready)",
                flush=True,
            )

    tasks = [asyncio.create_task(process_group(bk, gp)) for bk, gp in by_base.items()]
    await asyncio.gather(*tasks)
    return durations


async def run_async(args: argparse.Namespace) -> int:
    backend = get_backend(args.backend)

    if args.list_voices:
        if isinstance(backend, EdgeTTSBackend):
            voices = await backend.list_indian_voices()
            print(json.dumps({"backend": backend.name, "indian_voices": voices}, indent=2))
        else:
            print(json.dumps({"backend": backend.name, "voices": backend.default_voices()}, indent=2))
        return 0

    text_records = load_text_manifest(args.manifest)
    requested_voices = (
        [v.strip() for v in args.voices.split(",") if v.strip()]
        if args.voices and args.voices.lower() != "auto"
        else None
    )
    augmentations = [a.strip() for a in args.augmentations.split(",") if a.strip()]

    if args.dry_run:
        voices = requested_voices if requested_voices else backend.default_voices()
        plans = build_generation_plan(
            text_records=text_records,
            voices=voices,
            augmentations=augmentations,
            voices_per_utterance=args.voices_per_utterance,
            tts_backend=backend.name,
            audio_dir=args.audio_dir,
            hv2a_root=HV2A_ROOT,
            seed=args.seed,
            limit=args.limit,
        )
        # Estimate durations deterministically (~0.38s/word, min 0.6s) without touching disk or network
        rows = [
            clip_plan_to_manifest_row(
                p,
                duration_s=max(0.6, round(len(p.base.text_hinglish.split()) * 0.38, 3)),
                eval_subset=False,
            )
            for p in plans
        ]
        eval_ids = select_stratified_eval_subset(rows, target_size=args.eval_subset_size, seed=args.seed)
        for row in rows:
            row["eval_subset"] = row["clip_id"] in eval_ids
        stats = compute_audio_stats(rows, backend=backend, seed=args.seed, dry_run=True)
        print(
            json.dumps(
                {
                    "dry_run": True,
                    "sample_records": rows[:3],
                    "stats": {k: v for k, v in stats.items() if k != "stratified_eval_subset"},
                    "stratified_eval_subset_summary": {
                        k: v for k, v in stats["stratified_eval_subset"].items() if k != "clip_ids"
                    },
                },
                indent=2,
                ensure_ascii=False,
            )
        )
        return 0

    ffmpeg_bin = shutil.which(args.ffmpeg) or args.ffmpeg
    if shutil.which(ffmpeg_bin) is None and not Path(ffmpeg_bin).exists():
        raise RuntimeError(f"ffmpeg not found on PATH (tried {args.ffmpeg!r}).")

    voices = await backend.resolve_voices(requested_voices)
    print(f"[synth-audio] backend={backend.name} resolved voices ({len(voices)}): {voices}", flush=True)

    plans = build_generation_plan(
        text_records=text_records,
        voices=voices,
        augmentations=augmentations,
        voices_per_utterance=args.voices_per_utterance,
        tts_backend=backend.name,
        audio_dir=args.audio_dir,
        hv2a_root=HV2A_ROOT,
        seed=args.seed,
        limit=args.limit,
    )
    print(
        f"[synth-audio] planned {len(plans)} clips from {len(text_records)} text intents "
        f"(voices_per_utterance={args.voices_per_utterance}, concurrency={args.concurrency})",
        flush=True,
    )

    durations = await execute_generation(
        plans=plans,
        backend=backend,
        audio_dir=args.audio_dir,
        seed=args.seed,
        concurrency=args.concurrency,
        ffmpeg_bin=ffmpeg_bin,
    )

    rows = [clip_plan_to_manifest_row(p, duration_s=durations[p.clip_id], eval_subset=False) for p in plans]
    eval_ids = select_stratified_eval_subset(rows, target_size=args.eval_subset_size, seed=args.seed)
    for row in rows:
        row["eval_subset"] = row["clip_id"] in eval_ids

    jsonl_payload = "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows)
    atomic_write_text(args.out_manifest, jsonl_payload)

    stats = compute_audio_stats(rows, backend=backend, seed=args.seed, dry_run=False)
    atomic_write_text(args.out_stats, json.dumps(stats, indent=2, ensure_ascii=False) + "\n")

    print(
        json.dumps(
            {
                "written_manifest": str(args.out_manifest),
                "written_stats": str(args.out_stats),
                "total_clips": stats["total_clips"],
                "total_duration_min": stats["total_duration_min"],
                "by_augmentation": stats["by_augmentation"],
                "by_voice": stats["by_voice"],
                "stratified_eval_subset_count": stats["stratified_eval_subset"]["count"],
            },
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Generate Karta HV2A v0 synthetic Hinglish command audio clips and manifests."
    )
    parser.add_argument("--manifest", type=Path, default=MANIFESTS_DIR / "hv2a_text_intents_v0.jsonl")
    parser.add_argument("--out-manifest", type=Path, default=MANIFESTS_DIR / "hv2a_audio_manifest_v0.jsonl")
    parser.add_argument("--out-stats", type=Path, default=MANIFESTS_DIR / "hv2a_audio_stats.json")
    parser.add_argument("--audio-dir", type=Path, default=AUDIO_DIR)
    parser.add_argument("--backend", choices=("edge-tts", "indic-parler"), default="edge-tts")
    parser.add_argument(
        "--voices",
        type=str,
        default="auto",
        help="Comma-separated voice names, or 'auto' to select verified Indian neural voices.",
    )
    parser.add_argument("--voices-per-utterance", type=int, default=2)
    parser.add_argument(
        "--augmentations",
        type=str,
        default=",".join(VALID_AUGMENTATIONS),
        help="Comma-separated augmentations (clean,ambient_noise,telegram_opus,noisy_telegram).",
    )
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--concurrency", type=int, default=5)
    parser.add_argument("--limit", type=int, default=None, help="Optional cap on total generated clips.")
    parser.add_argument("--eval-subset-size", type=int, default=128)
    parser.add_argument("--ffmpeg", type=str, default="ffmpeg")
    parser.add_argument("--dry-run", action="store_true", help="Plan clips with zero network or audio writes.")
    parser.add_argument("--list-voices", action="store_true", help="List available Indian voices for backend.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    return asyncio.run(run_async(args))


if __name__ == "__main__":
    raise SystemExit(main())
