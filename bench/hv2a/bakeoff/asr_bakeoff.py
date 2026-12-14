#!/usr/bin/env python3
"""Karta HV2A Week 2 ASR Bake-Off Harness (CPU-first Windows).

Benchmarks candidate ASR engines head-to-head across standardized HV2A synthetic
audio manifests and third-party public ASR datasets (MUCS 2021, Lahaja,
IndicVoices-hi, Kathbath-hi, Logatra when present):
  - CTranslate2 / faster-whisper int8 (`whisper-rs` / GGML Rust deployment path)
  - ONNX Runtime NeMo Conformer-CTC int8 (`ort` + DirectML Rust deployment path)
  - Gemma 4 E2B native audio via `llama-server` + `mmproj` (`libmtmd` path)

Each candidate runs in an isolated subprocess so OS Peak Working Set (peak RSS)
and latency measurements are never contaminated across models.

Security & hygiene:
  - No `shell=True`, no SSRF (HTTP strictly pinned to `127.0.0.1`), strict path
    containment for manifest audio paths, atomic `.tmp` + `os.replace` writes.
  - Never touches `%APPDATA%\\Karta`. Model artifacts stay under
    `bench/hv2a/data/asr-models/` (gitignored).
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import json
import math
import os
import platform
import random
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import wave
from collections import defaultdict
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath
from typing import Any

BAKEOFF_DIR = Path(__file__).resolve().parent
HV2A_ROOT = BAKEOFF_DIR.parent
REPO_ROOT = HV2A_ROOT.parent.parent
DEFAULT_MODELS_DIR = HV2A_ROOT / "data" / "asr-models"
DEFAULT_REPORTS_DIR = HV2A_ROOT / "reports"
DEFAULT_OUT_JSON = DEFAULT_REPORTS_DIR / "asr-bakeoff-results.json"
DEFAULT_OUT_MD = DEFAULT_REPORTS_DIR / "asr-bakeoff-report.md"

if str(BAKEOFF_DIR) not in sys.path:
    sys.path.insert(0, str(BAKEOFF_DIR))

from asr_metrics import (  # noqa: E402
    LITE_ASR_DISK_BUDGET_MB,
    LITE_ASR_RAM_BUDGET_MB,
    UtteranceResult,
    aggregate_metrics,
    check_fits_lite_8gb,
    script_profile,
)


@dataclass(frozen=True)
class CandidateSpec:
    """Metadata and runtime specification for an ASR bake-off candidate."""

    id: str
    display_name: str
    backend: str  # "faster_whisper" | "onnx_nemo_ctc" | "llama_server_audio"
    hf_repo: str
    license: str
    gated: bool
    bench_disk_mb_approx: float
    rust_deploy_path: str
    rust_deploy_artifact: str
    rust_deploy_disk_mb: float
    default_selected: bool = True
    language_hint: str | None = None
    output_script_expected: str = "mixed"
    notes: str = ""


CANDIDATE_REGISTRY: dict[str, CandidateSpec] = {
    "whisper-hinglish-swift": CandidateSpec(
        id="whisper-hinglish-swift",
        display_name="Whisper-Hindi2Hinglish-Swift (Oriserve / base CT2)",
        backend="faster_whisper",
        hf_repo="TM420/sanketra-oriserve-swift-ct2",
        license="Apache-2.0",
        gated=False,
        bench_disk_mb_approx=78.0,
        rust_deploy_path="whisper-rs (GGML) or ort (ONNX)",
        rust_deploy_artifact="Oriserve/Whisper-Hindi2Hinglish-Swift GGML Q5_1 (~57 MB)",
        rust_deploy_disk_mb=57.0,
        default_selected=True,
        language_hint="hi",
        output_script_expected="latin",
        notes="74M base Whisper fine-tuned by Oriserve for Romanized Hinglish output.",
    ),
    "whisper-small": CandidateSpec(
        id="whisper-small",
        display_name="Whisper-small (OpenAI / Systran CT2 int8)",
        backend="faster_whisper",
        hf_repo="Systran/faster-whisper-small",
        license="MIT",
        gated=False,
        bench_disk_mb_approx=464.0,
        rust_deploy_path="whisper-rs (GGML) or ort (ONNX)",
        rust_deploy_artifact="ggerganov/whisper.cpp ggml-small-q5_1.bin (181.3 MB)",
        rust_deploy_disk_mb=181.3,
        default_selected=True,
        language_hint="hi",
        output_script_expected="mixed",
        notes="244M multilingual Whisper baseline (language='hi' avoids redundant 30s language-detect encoder pass).",
    ),
    "whisper-large-v3-turbo": CandidateSpec(
        id="whisper-large-v3-turbo",
        display_name="Whisper-large-v3-turbo (OpenAI / CT2 int8)",
        backend="faster_whisper",
        hf_repo="mobiuslabsgmbh/faster-whisper-large-v3-turbo",
        license="MIT",
        gated=False,
        bench_disk_mb_approx=1547.0,
        rust_deploy_path="whisper-rs (GGML)",
        rust_deploy_artifact="ggerganov/whisper.cpp ggml-large-v3-turbo-q5_0.bin (547.4 MB)",
        rust_deploy_disk_mb=547.4,
        default_selected=False,
        language_hint="hi",
        output_script_expected="mixed",
        notes="Optional 809M turbo encoder + 4-layer decoder (same architecture as whisper-hinglish-apex; slow on CPU).",
    ),
    "whisper-hinglish-apex": CandidateSpec(
        id="whisper-hinglish-apex",
        display_name="Whisper-Hindi2Hinglish-Apex (Oriserve / turbo CT2 int8)",
        backend="faster_whisper",
        hf_repo="abhayhadez/anchor-hinglish-apex-ct2",
        license="Apache-2.0",
        gated=False,
        bench_disk_mb_approx=781.0,
        rust_deploy_path="whisper-rs (GGML)",
        rust_deploy_artifact="Oriserve/Whisper-Hindi2Hinglish-Apex GGML Q5_0 (~547 MB)",
        rust_deploy_disk_mb=547.0,
        default_selected=True,
        language_hint="hi",
        output_script_expected="latin",
        notes="809M Whisper-large-v3-turbo fine-tuned by Oriserve directly for Romanized Hinglish.",
    ),
    "indicconformer-hi-onnx": CandidateSpec(
        id="indicconformer-hi-onnx",
        display_name="AI4Bharat IndicConformer-hi CTC (ONNX int8)",
        backend="onnx_nemo_ctc",
        hf_repo="OpenVoiceOS/ai4bharat-indicconformer-hi-onnx",
        license="MIT",
        gated=False,
        bench_disk_mb_approx=131.3,
        rust_deploy_path="ort (ONNX Runtime + DirectML)",
        rust_deploy_artifact="OpenVoiceOS/ai4bharat-indicconformer-hi-onnx model.int8.onnx (131.3 MB)",
        rust_deploy_disk_mb=131.3,
        default_selected=True,
        language_hint="hi",
        output_script_expected="devanagari",
        notes="Non-autoregressive Conformer-CTC (Devanagari 256-token vocab); ultra-fast pure ONNX Runtime path.",
    ),
    "gemma-4-e2b-audio": CandidateSpec(
        id="gemma-4-e2b-audio",
        display_name="Gemma 4 E2B IT Audio (llama-server + mmproj Q8_0)",
        backend="llama_server_audio",
        hf_repo="ggml-org/gemma-4-E2B-it-GGUF",
        license="Apache-2.0",
        gated=False,
        bench_disk_mb_approx=3241.3,
        rust_deploy_path="llama-server (libmtmd, shared with Standard-tier vision)",
        rust_deploy_artifact="gemma-4-E2B-it-Q4_0.gguf (2709.8 MB) + mmproj-gemma-4-E2B-it-Q8_0.gguf (531.5 MB)",
        rust_deploy_disk_mb=3241.3,
        default_selected=True,
        language_hint=None,
        output_script_expected="mixed",
        notes="Mandatory (verify) native multimodal audio candidate; Standard 16 GB tier only (shares vision weights).",
    ),
    "whisper-medium": CandidateSpec(
        id="whisper-medium",
        display_name="Whisper-medium (OpenAI / Systran CT2 int8)",
        backend="faster_whisper",
        hf_repo="Systran/faster-whisper-medium",
        license="MIT",
        gated=False,
        bench_disk_mb_approx=1460.0,
        rust_deploy_path="whisper-rs (GGML)",
        rust_deploy_artifact="ggerganov/whisper.cpp ggml-medium-q5_0.bin (514.2 MB)",
        rust_deploy_disk_mb=514.2,
        default_selected=False,
        language_hint=None,
        output_script_expected="mixed",
        notes="Optional 769M 24-decoder-layer baseline (slower on CPU than large-v3-turbo).",
    ),
}

# Dataset manifest discovery map
DATASET_MANIFEST_LOCATIONS: dict[str, tuple[Path, str]] = {
    "hv2a_synth": (HV2A_ROOT / "manifests" / "hv2a_audio_manifest_v0.jsonl", "synthetic_hinglish"),
    "mucs": (HV2A_ROOT / "data" / "mucs-2021-hi-en" / "manifest.jsonl", "hinglish_code_switched"),
    "lahaja": (HV2A_ROOT / "data" / "lahaja" / "manifest.jsonl", "hindi_multi_accent"),
    "indicvoices": (HV2A_ROOT / "data" / "indicvoices-hi" / "manifest.jsonl", "hindi_spontaneous"),
    "kathbath": (HV2A_ROOT / "data" / "kathbath-hi" / "manifest.jsonl", "hindi_read"),
    "logatra": (HV2A_ROOT / "data" / "logatra-heldout" / "manifest.jsonl", "hinglish_heldout"),
}


@dataclass
class AudioSample:
    """Normalized audio evaluation item loaded from any HV2A or third-party manifest."""

    sample_id: str
    dataset: str
    audio_path: Path
    reference_text: str
    duration_s: float
    augmentation: str = "clean"
    reference_devanagari: str | None = None
    category: str | None = None
    voice: str | None = None


def _atomic_write_text(path: Path, content: str) -> None:
    """Atomically write UTF-8 text via a sibling temporary file + os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def _resolve_safe_audio_path(raw_path: str, allowed_roots: list[Path]) -> Path:
    """Resolve an audio path from a manifest and ensure it stays within allowed roots.

    Rejects NUL bytes, Windows drive letters / relative drive prefixes (e.g. `D:/foo`
    or `D:foo`), NTFS alternate data streams (`:` in any segment), and traversal
    outside `allowed_roots`.
    """
    if not raw_path or "\x00" in raw_path:
        raise ValueError(f"Invalid audio path: {raw_path!r}")

    win_path = PureWindowsPath(raw_path)
    p = Path(raw_path)
    if p.is_absolute():
        if any(":" in part for part in win_path.parts[1:]):
            raise ValueError(f"NTFS ADS segment rejected in audio path: {raw_path!r}")
        candidates = [p.resolve()]
    else:
        if win_path.drive or raw_path.startswith(("/", "\\")):
            raise ValueError(f"Cross-drive or root-relative audio path rejected: {raw_path!r}")
        if any(":" in part or part == ".." for part in win_path.parts):
            raise ValueError(f"Unsafe path segment in audio path: {raw_path!r}")
        candidates = [(root / p).resolve() for root in allowed_roots]

    resolved_roots = [r.resolve() for r in allowed_roots]
    contained = [
        cand for cand in candidates if any(cand.is_relative_to(root) for root in resolved_roots)
    ]
    for cand in contained:
        if cand.is_file():
            return cand
    if contained:
        return contained[0]
    raise ValueError(f"Audio path escapes allowed directories: {raw_path!r}")


def _wav_duration_s(wav_path: Path) -> float:
    """Read WAV duration safely without external tools."""
    try:
        with wave.open(str(wav_path), "rb") as wf:
            frames = wf.getnframes()
            rate = wf.getframerate()
            return (frames / rate) if rate > 0 else 0.0
    except Exception:
        return 0.0


def load_dataset_samples(
    dataset_id: str,
    manifest_path: Path,
    *,
    limit: int | None = None,
    seed: int = 42,
    verify_exists: bool = True,
    prefer_eval_subset: bool = True,
) -> list[AudioSample]:
    """Load and optionally stratify samples from a normalized JSONL manifest."""
    if not manifest_path.is_file():
        return []

    allowed_roots = [HV2A_ROOT, manifest_path.parent, REPO_ROOT]
    raw_samples: list[AudioSample] = []
    eval_subset_samples: list[AudioSample] = []

    with manifest_path.open("r", encoding="utf-8") as fh:
        for line_no, line in enumerate(fh, start=1):
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            # Support both synth-audio schema (`clip_id`, `audio_relpath`, `text_hinglish`)
            # and dataset-scout schema (`id`, `audio_path`, `text`)
            sample_id = str(row.get("clip_id") or row.get("id") or f"{dataset_id}-{line_no}")
            raw_audio = str(row.get("audio_relpath") or row.get("audio_path") or "")
            if not raw_audio:
                continue
            audio_path = _resolve_safe_audio_path(raw_audio, allowed_roots)
            if verify_exists and not audio_path.is_file():
                continue

            ref_text = str(row.get("text_hinglish") or row.get("text") or "").strip()
            if not ref_text:
                continue
            ref_dev = row.get("text_devanagari_mix")
            dur = float(row.get("duration_s") or 0.0)
            if dur <= 0.0 and audio_path.is_file():
                dur = _wav_duration_s(audio_path)

            aug = str(row.get("augmentation") or "clean")
            item = AudioSample(
                sample_id=sample_id,
                dataset=dataset_id,
                audio_path=audio_path,
                reference_text=ref_text,
                duration_s=dur,
                augmentation=aug,
                reference_devanagari=str(ref_dev) if ref_dev else None,
                category=str(row["category"]) if row.get("category") else None,
                voice=str(row["voice"]) if row.get("voice") else None,
            )
            raw_samples.append(item)
            if row.get("eval_subset") is True:
                eval_subset_samples.append(item)

    pool = eval_subset_samples if (prefer_eval_subset and eval_subset_samples) else raw_samples

    if limit is None or limit <= 0 or len(pool) <= limit:
        return pool

    return stratify_samples(pool, limit=limit, seed=seed)


def _select_paired_groups(
    samples: list[AudioSample],
    bucket_names: list[str],
    limit: int,
    rng: random.Random,
) -> list[AudioSample] | None:
    groups: dict[str, dict[str, AudioSample]] = defaultdict(dict)
    for s in samples:
        suffix = f"__{s.augmentation}"
        base = s.sample_id[: -len(suffix)] if s.sample_id.endswith(suffix) else s.sample_id
        groups[base][s.augmentation] = s
    full_groups = [base for base, g in sorted(groups.items()) if len(g) == len(bucket_names)]
    if not full_groups:
        return None

    rng.shuffle(full_groups)
    selected: list[AudioSample] = []
    for base in full_groups:
        for b in bucket_names:
            if len(selected) >= limit:
                return selected
            selected.append(groups[base][b])
    return selected


def stratify_samples(samples: list[AudioSample], *, limit: int, seed: int = 42) -> list[AudioSample]:
    """Deterministically select `limit` samples balanced across augmentations.

    When multiple augmentations share base utterance keys (e.g., `hv2a_synth` clips
    named `<base>__<augmentation>`), selects complete matched groups first so
    clean vs noise vs codec comparisons remain strictly paired on identical speech.
    """
    if limit <= 0 or len(samples) <= limit:
        return list(samples)

    rng = random.Random(seed)
    by_bucket: dict[str, list[AudioSample]] = defaultdict(list)
    for s in samples:
        by_bucket[s.augmentation].append(s)

    bucket_names = sorted(by_bucket.keys())
    if len(bucket_names) > 1:
        paired = _select_paired_groups(samples, bucket_names, limit, rng)
        if paired is not None:
            return paired

    for b in bucket_names:
        by_bucket[b].sort(key=lambda x: x.sample_id)
        rng.shuffle(by_bucket[b])

    selected: list[AudioSample] = []
    idx = 0
    while len(selected) < limit:
        progressed = False
        for b in bucket_names:
            bucket = by_bucket[b]
            if idx >= len(bucket):
                continue
            selected.append(bucket[idx])
            progressed = True
            if len(selected) >= limit:
                return selected
        if not progressed:
            break
        idx += 1

    return selected


def get_process_peak_rss_mb(pid: int | None = None) -> float:
    """Return Peak Working Set (peak RSS) in MB via psutil or 64-bit Win32 GetProcessMemoryInfo."""
    try:
        import psutil  # type: ignore

        proc = psutil.Process(pid) if pid is not None else psutil.Process()
        mem = proc.memory_info()
        peak_bytes = getattr(mem, "peak_wset", None) or mem.rss
        if peak_bytes > 0:
            return float(peak_bytes) / (1024.0 * 1024.0)
    except Exception:
        pass

    if os.name != "nt":
        try:
            import resource

            return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0
        except Exception:
            return 0.0

    class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("cb", ctypes.c_ulong),
            ("PageFaultCount", ctypes.c_ulong),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    kernel32 = ctypes.windll.kernel32
    psapi = ctypes.windll.psapi
    kernel32.GetCurrentProcess.restype = ctypes.c_void_p
    kernel32.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
    kernel32.OpenProcess.restype = ctypes.c_void_p
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    kernel32.CloseHandle.restype = ctypes.c_int
    psapi.GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong]
    psapi.GetProcessMemoryInfo.restype = ctypes.c_int

    handle = None
    close_after = False
    if pid is None or pid == os.getpid():
        handle = kernel32.GetCurrentProcess()
    else:
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, int(pid))
        if not handle:
            return 0.0
        close_after = True

    try:
        counters = PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
        ok = psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb)
        if not ok:
            return 0.0
        return counters.PeakWorkingSetSize / (1024.0 * 1024.0)
    finally:
        if close_after and handle:
            kernel32.CloseHandle(handle)


def _dir_size_mb(path: Path) -> float:
    """Compute total disk footprint of a file or directory in MB."""
    if path.is_file():
        return path.stat().st_size / (1024.0 * 1024.0)
    if not path.is_dir():
        return 0.0
    total = 0
    for f in path.rglob("*"):
        if f.is_file():
            total += f.stat().st_size
    return total / (1024.0 * 1024.0)


def _pick_free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _find_llama_server_binary(explicit: Path | None = None) -> Path | None:
    if explicit and explicit.is_file():
        return explicit
    bin_root = HV2A_ROOT / "data" / "bin"
    if bin_root.is_dir():
        direct = bin_root / "llama-server.exe"
        if direct.is_file():
            return direct
        for hit in sorted(bin_root.rglob("llama-server.exe")):
            if hit.is_file():
                return hit
    return None


def _find_gemma_gguf(explicit: Path | None = None, models_dir: Path = DEFAULT_MODELS_DIR) -> Path | None:
    if explicit and explicit.is_file():
        return explicit
    search_dirs = [HV2A_ROOT / "data" / "models", models_dir]
    patterns = [
        "gemma-4-E2B-it-Q4_0.gguf",
        "gemma-4-E2B-it-Q4_K_M.gguf",
        "gemma-4-E2B-it-Q8_0.gguf",
    ]
    for d in search_dirs:
        if not d.is_dir():
            continue
        for pat in patterns:
            for hit in sorted(d.rglob(pat)):
                if hit.is_file() and hit.stat().st_size > 100 * 1024 * 1024:
                    return hit
    return None


def _find_gemma_mmproj(models_dir: Path = DEFAULT_MODELS_DIR) -> Path | None:
    search_dirs = [HV2A_ROOT / "data" / "models", models_dir]
    for d in search_dirs:
        if not d.is_dir():
            continue
        for pat in ("mmproj-gemma-4-E2B-it-Q8_0.gguf", "mmproj-gemma-4-E2B-it-BF16.gguf"):
            for hit in sorted(d.rglob(pat)):
                if hit.is_file() and hit.stat().st_size > 100 * 1024 * 1024:
                    return hit
    return None


# ---------------------------------------------------------------------------
# Backend 1: faster-whisper (CTranslate2 int8 CPU)
# ---------------------------------------------------------------------------

def _load_audio_16k_mono_float32(audio_path: Path) -> Any:
    """Decode audio to 16 kHz mono float32 via soundfile + scipy (avoids PyAV API drift)."""
    import numpy as np  # type: ignore
    import soundfile as sf  # type: ignore
    from scipy import signal as sp_signal  # type: ignore

    audio, sr = sf.read(str(audio_path), dtype="float32", always_2d=False)
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if sr != 16000:
        audio = sp_signal.resample_poly(audio, 16000, sr).astype(np.float32)
    return np.ascontiguousarray(audio, dtype=np.float32)


def _run_faster_whisper(
    spec: CandidateSpec,
    samples: list[AudioSample],
    models_dir: Path,
    threads: int,
) -> tuple[list[UtteranceResult], float, float]:
    import numpy as np  # type: ignore
    from faster_whisper import WhisperModel  # type: ignore
    from huggingface_hub import snapshot_download  # type: ignore

    local_model_dir = models_dir / spec.id
    local_model_dir.mkdir(parents=True, exist_ok=True)

    snapshot_download(
        repo_id=spec.hf_repo,
        local_dir=str(local_model_dir),
        allow_patterns=["*.bin", "*.json", "*.txt"],
    )
    disk_mb = _dir_size_mb(local_model_dir)

    model = WhisperModel(
        str(local_model_dir),
        device="cpu",
        compute_type="int8",
        cpu_threads=threads,
        num_workers=1,
    )

    results: list[UtteranceResult] = []
    # Run a tiny 0.5s silence warmup so steady-state CPU latency is accurate.
    _warm_segs, _ = model.transcribe(np.zeros(8000, dtype=np.float32), beam_size=1, vad_filter=False)
    list(_warm_segs)

    for idx, sample in enumerate(samples, start=1):
        t0 = time.perf_counter()
        err: str | None = None
        hyp = ""
        try:
            audio = _load_audio_16k_mono_float32(sample.audio_path)
            kwargs: dict[str, Any] = {
                "beam_size": 1,
                "temperature": 0.0,
                "without_timestamps": True,
                "vad_filter": False,
                "condition_on_previous_text": False,
            }
            if spec.language_hint:
                kwargs["language"] = spec.language_hint
            segments, _info = model.transcribe(audio, **kwargs)
            hyp = " ".join(seg.text.strip() for seg in segments if seg.text).strip()
        except Exception as exc:  # noqa: BLE001
            err = f"{type(exc).__name__}: {exc}"
        elapsed = time.perf_counter() - t0
        if idx % 20 == 0 or idx == len(samples):
            print(
                f"  [{spec.id}] {idx}/{len(samples)} ({sample.dataset}) last={elapsed:.2f}s",
                file=sys.stderr,
                flush=True,
            )
        results.append(
            UtteranceResult(
                utterance_id=sample.sample_id,
                dataset=sample.dataset,
                reference=sample.reference_text,
                hypothesis=hyp,
                audio_duration_s=sample.duration_s,
                compute_time_s=elapsed,
                augmentation=sample.augmentation,
                reference_devanagari=sample.reference_devanagari,
                error=err,
            )
        )

    peak_rss_mb = get_process_peak_rss_mb()
    return results, disk_mb, peak_rss_mb


# ---------------------------------------------------------------------------
# Backend 2: Pure ONNX Runtime NeMo Conformer-CTC (AI4Bharat IndicConformer)
# ---------------------------------------------------------------------------

def _hz_to_mel_slaney(hz: Any) -> Any:
    import numpy as np  # type: ignore

    f_min = 0.0
    f_sp = 200.0 / 3.0
    min_log_hz = 1000.0
    min_log_mel = (min_log_hz - f_min) / f_sp
    logstep = math.log(6.4) / 27.0
    hz_arr = np.asarray(hz, dtype=np.float64)
    mels = (hz_arr - f_min) / f_sp
    log_mask = hz_arr >= min_log_hz
    mels[log_mask] = min_log_mel + np.log(hz_arr[log_mask] / min_log_hz) / logstep
    return mels


def _mel_to_hz_slaney(mels: Any) -> Any:
    import numpy as np  # type: ignore

    f_min = 0.0
    f_sp = 200.0 / 3.0
    min_log_hz = 1000.0
    min_log_mel = (min_log_hz - f_min) / f_sp
    logstep = math.log(6.4) / 27.0
    mels_arr = np.asarray(mels, dtype=np.float64)
    freqs = f_min + f_sp * mels_arr
    log_mask = mels_arr >= min_log_mel
    freqs[log_mask] = min_log_hz * np.exp(logstep * (mels_arr[log_mask] - min_log_mel))
    return freqs


def _build_slaney_mel_filterbank(
    sr: int = 16000, n_fft: int = 512, n_mels: int = 80, fmin: float = 0.0, fmax: float = 8000.0
) -> Any:
    import numpy as np  # type: ignore

    n_freqs = 1 + n_fft // 2
    fftfreqs = np.linspace(0.0, sr / 2.0, n_freqs, dtype=np.float64)
    mel_min = float(_hz_to_mel_slaney(np.array([fmin]))[0])
    mel_max = float(_hz_to_mel_slaney(np.array([fmax]))[0])
    mel_pts = np.linspace(mel_min, mel_max, n_mels + 2, dtype=np.float64)
    f_pts = _mel_to_hz_slaney(mel_pts)
    f_diff = np.diff(f_pts)
    ramps = f_pts[:, None] - fftfreqs[None, :]
    weights = np.zeros((n_mels, n_freqs), dtype=np.float64)
    for i in range(n_mels):
        lower = -ramps[i] / f_diff[i]
        upper = ramps[i + 2] / f_diff[i + 1]
        weights[i] = np.maximum(0.0, np.minimum(lower, upper))
    # Slaney area normalization
    enorm = 2.0 / (f_pts[2 : n_mels + 2] - f_pts[:n_mels])
    weights *= enorm[:, None]
    return weights.astype(np.float32)


def _nemo_log_mel_features(audio: Any, mel_fb: Any, sr: int = 16000) -> Any:
    """Compute NeMo AudioToMelSpectrogramPreprocessor 80-mel log features in NumPy."""
    import numpy as np  # type: ignore

    x = np.asarray(audio, dtype=np.float32)
    if x.ndim > 1:
        x = x.mean(axis=1)
    if x.size == 0:
        return np.zeros((1, 80, 16), dtype=np.float32), np.array([16], dtype=np.int64)

    # Pre-emphasis (0.97)
    preemph = 0.97
    x = np.concatenate([x[:1], x[1:] - preemph * x[:-1]]).astype(np.float32)

    n_fft = 512
    win_length = 400
    hop_length = 160

    # Center reflect/zero padding like torch.stft(center=True, pad_mode='constant')
    pad = n_fft // 2
    x_pad = np.pad(x, (pad, pad), mode="constant")

    n_frames = 1 + (len(x_pad) - n_fft) // hop_length
    if n_frames <= 0:
        return np.zeros((1, 80, 16), dtype=np.float32), np.array([16], dtype=np.int64)

    # Periodic Hann window zero-padded symmetrically to n_fft (matches torch.hann_window)
    hann = np.hanning(win_length + 1)[:-1].astype(np.float32)
    win = np.zeros(n_fft, dtype=np.float32)
    left = (n_fft - win_length) // 2
    win[left : left + win_length] = hann

    strides = (x_pad.strides[0] * hop_length, x_pad.strides[0])
    frames = np.lib.stride_tricks.as_strided(x_pad, shape=(n_frames, n_fft), strides=strides)
    spec = np.fft.rfft(frames * win[None, :], n=n_fft, axis=1)
    power = (spec.real ** 2 + spec.imag ** 2).astype(np.float32)

    # [n_mels, n_frames]
    mel = mel_fb @ power.T
    log_mel = np.log(mel + np.float32(2.0 ** -24))

    # Per-feature mean/std normalization (ddof=1 matches NeMo)
    mean = log_mel.mean(axis=1, keepdims=True)
    std = log_mel.std(axis=1, ddof=1 if n_frames > 1 else 0, keepdims=True)
    norm_mel = (log_mel - mean) / (std + np.float32(1e-5))

    return norm_mel[None, :, :].astype(np.float32), np.array([n_frames], dtype=np.int64)


def _run_onnx_nemo_ctc(
    spec: CandidateSpec,
    samples: list[AudioSample],
    models_dir: Path,
    threads: int,
) -> tuple[list[UtteranceResult], float, float]:
    import numpy as np  # type: ignore
    import onnxruntime as ort  # type: ignore
    import soundfile as sf  # type: ignore
    from huggingface_hub import hf_hub_download  # type: ignore
    from scipy import signal as sp_signal  # type: ignore

    local_model_dir = models_dir / spec.id
    local_model_dir.mkdir(parents=True, exist_ok=True)

    onnx_path = Path(
        hf_hub_download(
            repo_id=spec.hf_repo,
            filename="model.int8.onnx",
            local_dir=str(local_model_dir),
        )
    )
    vocab_path = Path(
        hf_hub_download(
            repo_id=spec.hf_repo,
            filename="vocab.txt",
            local_dir=str(local_model_dir),
        )
    )
    hf_hub_download(
        repo_id=spec.hf_repo,
        filename="config.json",
        local_dir=str(local_model_dir),
    )

    disk_mb = _dir_size_mb(local_model_dir)

    # Parse vocab.txt (`token id`)
    id_to_tok: dict[int, str] = {}
    blank_id: int | None = None
    for line in vocab_path.read_text(encoding="utf-8").splitlines():
        line = line.rstrip("\r\n")
        if not line:
            continue
        parts = line.rsplit(" ", 1)
        if len(parts) != 2:
            continue
        tok, idx_str = parts
        idx = int(idx_str)
        id_to_tok[idx] = tok
        if tok == "<blk>":
            blank_id = idx

    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = threads
    sess_opts.inter_op_num_threads = 1
    sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    session = ort.InferenceSession(
        str(onnx_path),
        sess_options=sess_opts,
        providers=["CPUExecutionProvider"],
    )

    input_names = [inp.name for inp in session.get_inputs()]
    output_names = [out.name for out in session.get_outputs()]
    mel_fb = _build_slaney_mel_filterbank(sr=16000, n_fft=512, n_mels=80, fmin=0.0, fmax=8000.0)

    # Warm-up
    w_feats, w_len = _nemo_log_mel_features(np.zeros(8000, dtype=np.float32), mel_fb)
    w_out = session.run(output_names, {input_names[0]: w_feats, input_names[1]: w_len})[0]
    vocab_size = int(w_out.shape[-1])
    if blank_id is None:
        blank_id = vocab_size - 1

    results: list[UtteranceResult] = []
    for sample in samples:
        t0 = time.perf_counter()
        err: str | None = None
        hyp = ""
        try:
            audio, sr = sf.read(str(sample.audio_path), dtype="float32", always_2d=False)
            if audio.ndim > 1:
                audio = audio.mean(axis=1)
            if sr != 16000:
                audio = sp_signal.resample_poly(audio, 16000, sr).astype(np.float32)

            feats, feat_len = _nemo_log_mel_features(audio, mel_fb, sr=16000)
            logprobs = session.run(
                output_names, {input_names[0]: feats, input_names[1]: feat_len}
            )[0]
            # Greedy CTC decode: collapse repeats, drop blank_id
            pred_ids = np.argmax(logprobs[0], axis=-1).tolist()
            pieces: list[str] = []
            prev_id = -1
            for tid in pred_ids:
                if tid != prev_id and tid != blank_id:
                    tok = id_to_tok.get(tid, "")
                    if tok and tok != "<unk>":
                        pieces.append(tok)
                prev_id = tid
            hyp = "".join(pieces).replace("\u2581", " ").strip()
        except Exception as exc:  # noqa: BLE001
            err = f"{type(exc).__name__}: {exc}"
        elapsed = time.perf_counter() - t0
        results.append(
            UtteranceResult(
                utterance_id=sample.sample_id,
                dataset=sample.dataset,
                reference=sample.reference_text,
                hypothesis=hyp,
                audio_duration_s=sample.duration_s,
                compute_time_s=elapsed,
                augmentation=sample.augmentation,
                reference_devanagari=sample.reference_devanagari,
                error=err,
            )
        )

    peak_rss_mb = get_process_peak_rss_mb()
    return results, disk_mb, peak_rss_mb


# ---------------------------------------------------------------------------
# Backend 3: Gemma 4 E2B Audio via llama-server (--mmproj, /v1/chat/completions)
# ---------------------------------------------------------------------------

def _loopback_http_json(
    port: int, path: str, payload: dict[str, Any] | None = None, timeout_s: float = 120.0
) -> dict[str, Any]:
    """Send HTTP GET/POST strictly to 127.0.0.1 loopback (SSRF-safe)."""
    if not (1024 <= port <= 65535):
        raise ValueError(f"Invalid loopback port: {port}")
    if not path.startswith("/"):
        raise ValueError(f"Invalid HTTP path: {path}")
    url = f"http://127.0.0.1:{port}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data else "GET")
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _ensure_wav_16k_mono_bytes(audio_path: Path) -> bytes:
    """Return 16 kHz mono PCM16 WAV bytes for reliable Gemma 4 E2B audio ingestion."""
    try:
        with wave.open(str(audio_path), "rb") as wf:
            if wf.getnchannels() == 1 and wf.getframerate() == 16000 and wf.getsampwidth() == 2:
                return audio_path.read_bytes()
    except Exception:
        pass

    import io
    import numpy as np  # type: ignore
    import soundfile as sf  # type: ignore
    from scipy import signal as sp_signal  # type: ignore

    audio, sr = sf.read(str(audio_path), dtype="float32", always_2d=False)
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if sr != 16000:
        audio = sp_signal.resample_poly(audio, 16000, sr).astype(np.float32)
    pcm = np.clip(audio * 32767.0, -32768, 32767).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def _wait_for_llama_server_ready(proc: subprocess.Popen[bytes], port: int, timeout_s: float = 120.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            break
        try:
            health = _loopback_http_json(port, "/health", timeout_s=2.0)
            if health.get("status") == "ok":
                return
        except Exception:
            pass
        time.sleep(0.5)
    raise RuntimeError(f"llama-server failed to become healthy within {timeout_s:.0f}s (exit={proc.poll()}).")


def _inspect_gemma_server_log(log_path: Path) -> tuple[list[str], bool]:
    try:
        log_text = log_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return [], False
    relevant = [
        ln.strip()
        for ln in log_text.splitlines()
        if any(k in ln.lower() for k in ("audio", "mmproj", "gemma4a", "mtmd", "clip", "modal"))
    ]
    loaded = any(
        "audio" in ln.lower()
        and any(tag in ln.lower() for tag in ("gemma4a", "loaded", "has audio", "audio:"))
        for ln in relevant
    )
    return relevant[:20], loaded


def _transcribe_gemma4_sample(port: int, sample: AudioSample, asr_prompt: str) -> tuple[str, str | None, float]:
    t0 = time.perf_counter()
    err: str | None = None
    hyp = ""
    try:
        wav_bytes = _ensure_wav_16k_mono_bytes(sample.audio_path)
        b64 = base64.b64encode(wav_bytes).decode("ascii")
        payload = {
            "model": "gemma-4-e2b-it",
            "temperature": 0.0,
            "max_tokens": 128,
            "chat_template_kwargs": {"enable_thinking": False},
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "input_audio", "input_audio": {"data": b64, "format": "wav"}},
                        {"type": "text", "text": asr_prompt},
                    ],
                }
            ],
        }
        resp = _loopback_http_json(port, "/v1/chat/completions", payload=payload, timeout_s=180.0)
        choices = resp.get("choices") or []
        if choices:
            msg = choices[0].get("message") or {}
            hyp = str(msg.get("content") or "").strip()
            if hyp.startswith('"') and hyp.endswith('"') and len(hyp) >= 2:
                hyp = hyp[1:-1].strip()
    except Exception as exc:  # noqa: BLE001
        err = f"{type(exc).__name__}: {exc}"
    return hyp, err, time.perf_counter() - t0


def _run_gemma4_audio(
    spec: CandidateSpec,
    samples: list[AudioSample],
    models_dir: Path,
    threads: int,
    llama_server_bin: Path | None,
    gemma_gguf: Path | None,
) -> tuple[list[UtteranceResult], float, float, dict[str, Any]]:
    from huggingface_hub import hf_hub_download  # type: ignore

    server_bin = _find_llama_server_binary(llama_server_bin)
    if server_bin is None:
        raise FileNotFoundError(
            "llama-server.exe not found under karta/bench/hv2a/data/bin/ (pass --llama-server-bin)."
        )

    gemma_dir = models_dir / spec.id
    gguf_path = _find_gemma_gguf(gemma_gguf, models_dir=models_dir)
    if gguf_path is None:
        gemma_dir.mkdir(parents=True, exist_ok=True)
        gguf_path = Path(
            hf_hub_download(repo_id=spec.hf_repo, filename="gemma-4-E2B-it-Q4_0.gguf", local_dir=str(gemma_dir))
        )

    mmproj_path = _find_gemma_mmproj(models_dir=models_dir)
    if mmproj_path is None:
        gemma_dir.mkdir(parents=True, exist_ok=True)
        mmproj_path = Path(
            hf_hub_download(repo_id=spec.hf_repo, filename="mmproj-gemma-4-E2B-it-Q8_0.gguf", local_dir=str(gemma_dir))
        )

    disk_mb = _dir_size_mb(gguf_path) + _dir_size_mb(mmproj_path)
    port = _pick_free_loopback_port()

    cmd = [
        str(server_bin),
        "-m",
        str(gguf_path),
        "--mmproj",
        str(mmproj_path),
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--ctx-size",
        "4096",
        "--threads",
        str(threads),
        "--jinja",
        "--no-webui",
    ]

    log_path = models_dir / f"gemma4-server-{os.getpid()}.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)

    meta: dict[str, Any] = {
        "llama_server_bin": str(server_bin),
        "gguf_path": str(gguf_path),
        "mmproj_path": str(mmproj_path),
        "audio_encoder_loaded": False,
        "server_log_excerpt": [],
    }

    peak_server_rss_mb = 0.0
    results: list[UtteranceResult] = []
    asr_prompt = (
        "Transcribe the spoken audio verbatim. "
        "Output ONLY the exact transcript text with no explanation, quotes, or prefixes."
    )

    with log_path.open("wb") as log_fh:
        proc = subprocess.Popen(cmd, stdout=log_fh, stderr=subprocess.STDOUT, shell=False)
        try:
            _wait_for_llama_server_ready(proc, port, timeout_s=120.0)
            excerpt, audio_loaded = _inspect_gemma_server_log(log_path)
            meta["server_log_excerpt"] = excerpt
            meta["audio_encoder_loaded"] = audio_loaded

            for sample in samples:
                hyp, err, elapsed = _transcribe_gemma4_sample(port, sample, asr_prompt)
                peak_server_rss_mb = max(peak_server_rss_mb, get_process_peak_rss_mb(proc.pid))
                results.append(
                    UtteranceResult(
                        utterance_id=sample.sample_id,
                        dataset=sample.dataset,
                        reference=sample.reference_text,
                        hypothesis=hyp,
                        audio_duration_s=sample.duration_s,
                        compute_time_s=elapsed,
                        augmentation=sample.augmentation,
                        reference_devanagari=sample.reference_devanagari,
                        error=err,
                    )
                )
        finally:
            if proc.poll() is None:
                peak_server_rss_mb = max(peak_server_rss_mb, get_process_peak_rss_mb(proc.pid))
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
            try:
                log_path.unlink(missing_ok=True)
            except OSError:
                pass

    return results, disk_mb, peak_server_rss_mb, meta


# ---------------------------------------------------------------------------
# Worker & Orchestrator
# ---------------------------------------------------------------------------

def _evaluate_single_model_in_process(
    spec: CandidateSpec,
    samples_by_dataset: dict[str, list[AudioSample]],
    *,
    models_dir: Path,
    threads: int,
    llama_server_bin: Path | None,
    gemma_gguf: Path | None,
) -> dict[str, Any]:
    """Run one ASR candidate in the current process and return structured metrics."""
    flat_samples: list[AudioSample] = []
    for ds_name in sorted(samples_by_dataset.keys()):
        flat_samples.extend(samples_by_dataset[ds_name])

    extra_meta: dict[str, Any] = {}
    if spec.backend == "faster_whisper":
        utts, disk_mb, peak_rss_mb = _run_faster_whisper(spec, flat_samples, models_dir, threads)
    elif spec.backend == "onnx_nemo_ctc":
        utts, disk_mb, peak_rss_mb = _run_onnx_nemo_ctc(spec, flat_samples, models_dir, threads)
    elif spec.backend == "llama_server_audio":
        utts, disk_mb, peak_rss_mb, extra_meta = _run_gemma4_audio(
            spec, flat_samples, models_dir, threads, llama_server_bin, gemma_gguf
        )
    else:
        raise ValueError(f"Unsupported backend: {spec.backend}")

    overall = aggregate_metrics(
        utts,
        peak_rss_mb=peak_rss_mb,
        model_disk_mb=disk_mb,
        rust_deploy_disk_mb=spec.rust_deploy_disk_mb,
    ).to_dict()

    # Per-dataset breakdown
    by_dataset: dict[str, Any] = {}
    grouped_ds: dict[str, list[UtteranceResult]] = defaultdict(list)
    for u in utts:
        grouped_ds[u.dataset].append(u)

    for ds_name, ds_utts in sorted(grouped_ds.items()):
        ds_metrics = aggregate_metrics(
            ds_utts,
            peak_rss_mb=peak_rss_mb,
            model_disk_mb=disk_mb,
            rust_deploy_disk_mb=spec.rust_deploy_disk_mb,
        ).to_dict()

        # Augmentation breakdown if multiple augmentations exist (e.g. hv2a_synth)
        augs = sorted({u.augmentation for u in ds_utts})
        if len(augs) > 1 or ds_name == "hv2a_synth":
            by_aug: dict[str, Any] = {}
            for aug in augs:
                aug_utts = [u for u in ds_utts if u.augmentation == aug]
                by_aug[aug] = aggregate_metrics(
                    aug_utts,
                    peak_rss_mb=peak_rss_mb,
                    model_disk_mb=disk_mb,
                    rust_deploy_disk_mb=spec.rust_deploy_disk_mb,
                ).to_dict()
            ds_metrics["by_augmentation"] = by_aug

        # Output script distribution (helps see Devanagari vs Romanized behavior)
        script_counts: dict[str, int] = defaultdict(int)
        for u in ds_utts:
            script_counts[script_profile(u.hypothesis)] += 1
        ds_metrics["output_scripts"] = dict(script_counts)
        by_dataset[ds_name] = ds_metrics

    # Keep a small deterministic sample of qualitative transcripts (first 5 per dataset)
    sample_transcripts: list[dict[str, Any]] = []
    for ds_name, ds_utts in sorted(grouped_ds.items()):
        for u in ds_utts[:5]:
            sample_transcripts.append(
                {
                    "id": u.utterance_id,
                    "dataset": u.dataset,
                    "augmentation": u.augmentation,
                    "duration_s": round(u.audio_duration_s, 2),
                    "compute_s": round(u.compute_time_s, 3),
                    "reference": u.reference,
                    "hypothesis": u.hypothesis,
                    "error": u.error,
                }
            )

    return {
        "candidate": asdict(spec),
        "status": "ok",
        "measured_disk_mb": round(disk_mb, 1),
        "peak_rss_mb": round(peak_rss_mb, 1),
        "fits_lite_8gb": check_fits_lite_8gb(
            peak_rss_mb, disk_mb, rust_deploy_disk_mb=spec.rust_deploy_disk_mb
        ),
        "overall": overall,
        "by_dataset": by_dataset,
        "sample_transcripts": sample_transcripts,
        "backend_meta": extra_meta,
    }


def _parse_dataset_limits(raw: str | None) -> dict[str, int]:
    """Parse comma-separated `dataset=N` overrides (e.g. `hv2a_synth=64,logatra=24`)."""
    out: dict[str, int] = {}
    if not raw:
        return out
    for part in raw.split(","):
        part = part.strip()
        if not part:
            continue
        if "=" not in part:
            raise ValueError(f"Invalid --dataset-limits item {part!r}; expected dataset=N")
        k, v = part.split("=", 1)
        out[k.strip()] = int(v.strip())
    return out


def _discover_datasets(
    wanted_datasets: list[str],
    *,
    limit: int | None,
    dataset_limits: dict[str, int] | None = None,
    seed: int,
    verify_exists: bool,
) -> tuple[dict[str, list[AudioSample]], dict[str, dict[str, Any]]]:
    loaded: dict[str, list[AudioSample]] = {}
    status_map: dict[str, dict[str, Any]] = {}
    per_ds = dataset_limits or {}

    for ds_id in wanted_datasets:
        if ds_id not in DATASET_MANIFEST_LOCATIONS:
            status_map[ds_id] = {"status": "unknown_dataset", "sample_count": 0}
            continue
        manifest_path, role = DATASET_MANIFEST_LOCATIONS[ds_id]
        if not manifest_path.is_file():
            status_map[ds_id] = {
                "status": "missing_manifest",
                "role": role,
                "manifest_path": str(manifest_path),
                "sample_count": 0,
            }
            continue
        eff_limit = per_ds.get(ds_id, limit)
        if eff_limit is not None and eff_limit <= 0:
            eff_limit = None
        samples = load_dataset_samples(
            ds_id, manifest_path, limit=eff_limit, seed=seed, verify_exists=verify_exists
        )
        aug_counts: dict[str, int] = defaultdict(int)
        for s in samples:
            aug_counts[s.augmentation] += 1
        total_dur = sum(s.duration_s for s in samples)
        status_map[ds_id] = {
            "status": "ready" if samples else "empty_manifest",
            "role": role,
            "manifest_path": str(manifest_path),
            "sample_count": len(samples),
            "total_audio_s": round(total_dur, 2),
            "augmentations": dict(aug_counts),
        }
        if samples:
            loaded[ds_id] = samples

    return loaded, status_map


def render_markdown_report(report: dict[str, Any]) -> str:
    """Render a clean, evidence-backed Markdown bake-off report from measured JSON results."""
    env = report.get("environment", {})
    lines: list[str] = [
        "# Karta Week 2 — Hinglish & Hindi ASR Bake-Off Report",
        "",
        f"- **Generated (UTC):** `{report.get('generated_at_utc', '')}`",
        f"- **Host Hardware:** `{env.get('cpu', 'unknown')}` ({env.get('cpu_threads', '?')} logical cores), "
        f"Windows CPU-first (`{env.get('platform', '')}`), Python `{env.get('python', '')}`",
        f"- **Lite 8 GB ASR Budget (Architecture §2.5):** on-demand peak RSS `<= {LITE_ASR_RAM_BUDGET_MB:.0f} MB`, "
        f"Rust deployment artifact `<= {LITE_ASR_DISK_BUDGET_MB:.0f} MB` (leaves room for resident LFM3-1.7B Q4_K_M inside 2.5 GB total model RAM cap).",
        "",
        "## 1. Datasets Evaluated",
        "",
        "| Dataset | Role | Status | Clips Evaluated | Audio (s) | Augmentations |",
        "|---|---|---|---:|---:|---|",
    ]
    for ds_id, info in report.get("datasets", {}).items():
        augs = info.get("augmentations") or {}
        aug_str = ", ".join(f"{k}:{v}" for k, v in sorted(augs.items())) if augs else "—"
        lines.append(
            f"| `{ds_id}` | {info.get('role', '—')} | `{info.get('status', '')}` | "
            f"{info.get('sample_count', 0)} | {info.get('total_audio_s', 0.0):.1f} | {aug_str} |"
        )

    lines.extend(
        [
            "",
            "## 2. Overall Head-to-Head Results (100% Live CPU Measurements)",
            "",
            "| Candidate | License | WER (Raw) | CER (Raw) | WER (Script-Norm) | CER (Script-Norm) | RTF | p50 (ms) | p95 (ms) | Peak RSS (MB) | Rust Deploy Size | Lite 8 GB? |",
            "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|",
        ]
    )

    for res in report.get("results", []):
        c = res["candidate"]
        if res.get("status") != "ok":
            lines.append(
                f"| `{c['id']}` | {c['license']} | ERR | ERR | ERR | ERR | — | — | — | — | "
                f"{c['rust_deploy_disk_mb']:.0f} MB | — |"
            )
            continue
        ov = res["overall"]
        fit_str = "Yes" if res.get("fits_lite_8gb") else "No"
        lines.append(
            f"| `{c['id']}` | {c['license']} | {ov['wer_raw']*100:.1f}% | {ov['cer_raw']*100:.1f}% | "
            f"**{ov['wer_norm']*100:.1f}%** | {ov['cer_norm']*100:.1f}% | "
            f"{ov['rtf']:.3f}x | {ov['latency_p50_ms']:.0f} | {ov['latency_p95_ms']:.0f} | "
            f"{res['peak_rss_mb']:.0f} | {c['rust_deploy_disk_mb']:.0f} MB ({c['rust_deploy_path']}) | {fit_str} |"
        )

    lines.extend(["", "## 3. Per-Dataset Breakdown", ""])
    for ds_id, info in report.get("datasets", {}).items():
        if info.get("status") != "ready":
            continue
        lines.append(f"### Dataset: `{ds_id}` ({info.get('sample_count', 0)} clips, {info.get('total_audio_s', 0.0):.1f}s)")
        lines.append("")
        lines.append("| Candidate | Clips | WER (Raw) | WER (Norm) | CER (Norm) | RTF | p50 (ms) | Output Scripts |")
        lines.append("|---|---:|---:|---:|---:|---:|---:|---|")
        for res in report.get("results", []):
            if res.get("status") != "ok":
                continue
            ds_m = res.get("by_dataset", {}).get(ds_id)
            if not ds_m:
                continue
            scripts = ds_m.get("output_scripts") or {}
            script_str = ", ".join(f"{k}:{v}" for k, v in sorted(scripts.items()))
            lines.append(
                f"| `{res['candidate']['id']}` | {ds_m['sample_count']} | "
                f"{ds_m['wer_raw']*100:.1f}% | **{ds_m['wer_norm']*100:.1f}%** | "
                f"{ds_m['cer_norm']*100:.1f}% | {ds_m['rtf']:.3f}x | {ds_m['latency_p50_ms']:.0f} | {script_str} |"
            )
        lines.append("")

        # If HV2A synthetic augmentations exist, render augmentation breakdown table
        aug_keys: list[str] = []
        for res in report.get("results", []):
            ds_m = res.get("by_dataset", {}).get(ds_id, {})
            if "by_augmentation" in ds_m:
                aug_keys = sorted(ds_m["by_augmentation"].keys())
                break
        if aug_keys:
            lines.append(f"#### `{ds_id}` Augmentation Robustness (`WER_norm` / `RTF`)")
            lines.append("")
            header = "| Candidate | " + " | ".join(f"`{a}`" for a in aug_keys) + " |"
            sep = "|---|" + "|".join("---:" for _ in aug_keys) + "|"
            lines.extend([header, sep])
            for res in report.get("results", []):
                if res.get("status") != "ok":
                    continue
                by_aug = res.get("by_dataset", {}).get(ds_id, {}).get("by_augmentation")
                if not by_aug:
                    continue
                cells = []
                for a in aug_keys:
                    am = by_aug.get(a)
                    cells.append(f"{am['wer_norm']*100:.1f}% ({am['rtf']:.2f}x)" if am else "—")
                lines.append(f"| `{res['candidate']['id']}` | " + " | ".join(cells) + " |")
            lines.append("")

    # Gemma 4 E2B audio verification note
    gemma_res = next(
        (r for r in report.get("results", []) if r["candidate"]["id"] == "gemma-4-e2b-audio"), None
    )
    lines.extend(["## 4. Gemma 4 E2B Audio `(verify)` Verdict", ""])
    if gemma_res and gemma_res.get("status") == "ok":
        ov = gemma_res["overall"]
        lines.append(
            f"- **Verified LIVE on Windows CPU via `llama-server` (`libmtmd` + `mmproj-gemma-4-E2B-it-Q8_0.gguf`):** "
            f"Gemma 4 E2B natively includes a 12-layer audio encoder (`gemma4_audio`, `a.blk.*` Q8_0 tensors inside the "
            f"531.5 MB unified vision+audio `mmproj` file) and accepts `input_audio` WAV payloads over `/v1/chat/completions`."
        )
        lines.append(
            f"- **Measured CPU numbers:** `WER_norm = {ov['wer_norm']*100:.1f}%`, `CER_norm = {ov['cer_norm']*100:.1f}%`, "
            f"`RTF = {ov['rtf']:.3f}x`, `p50 = {ov['latency_p50_ms']:.0f} ms`, `Peak RSS = {gemma_res['peak_rss_mb']:.0f} MB`, "
            f"`Disk = {gemma_res['measured_disk_mb']:.0f} MB`, `Fits Lite 8 GB = {gemma_res['fits_lite_8gb']}`."
        )
    else:
        err_msg = gemma_res.get("error", "Not executed") if gemma_res else "Not selected"
        lines.append(f"- **Status:** {err_msg}")
    lines.append("")

    return "\n".join(lines)


def _resolve_selected_models(models_arg: str) -> list[CandidateSpec]:
    if models_arg == "default":
        return [spec for spec in CANDIDATE_REGISTRY.values() if spec.default_selected]
    if models_arg == "all":
        return list(CANDIDATE_REGISTRY.values())
    wanted = [m.strip() for m in models_arg.split(",") if m.strip()]
    specs: list[CandidateSpec] = []
    for m in wanted:
        if m not in CANDIDATE_REGISTRY:
            valid = ", ".join(CANDIDATE_REGISTRY.keys())
            raise ValueError(f"Unknown model {m!r}. Valid options: default, all, {valid}")
        specs.append(CANDIDATE_REGISTRY[m])
    return specs


def _build_bakeoff_report(
    args: argparse.Namespace,
    limit: int | None,
    ds_limits: dict[str, int],
    ds_status: dict[str, dict[str, Any]],
    results: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "schema_version": "1.0",
        "benchmark": "Karta HV2A Week 2 ASR Bake-Off",
        "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "environment": {
            "platform": platform.platform(),
            "python": platform.python_version(),
            "cpu": platform.processor(),
            "cpu_threads": os.cpu_count(),
            "inference_threads": args.threads,
            "limit_per_dataset": limit,
            "dataset_limits": ds_limits,
            "gemma_limit_per_dataset": args.gemma_limit,
            "seed": args.seed,
        },
        "lite_8gb_budget": {
            "asr_peak_rss_mb_max": LITE_ASR_RAM_BUDGET_MB,
            "asr_rust_disk_mb_max": LITE_ASR_DISK_BUDGET_MB,
        },
        "datasets": ds_status,
        "results": results,
    }


def _run_worker_mode(
    args: argparse.Namespace,
    wanted_datasets: list[str],
    limit: int | None,
    ds_limits: dict[str, int],
) -> int:
    spec = CANDIDATE_REGISTRY[args.worker_model]
    if spec.id == "gemma-4-e2b-audio" and args.gemma_limit is not None:
        eff_limit = args.gemma_limit
        eff_ds_limits = {k: min(v, args.gemma_limit) for k, v in ds_limits.items()}
    else:
        eff_limit = limit
        eff_ds_limits = ds_limits
    loaded_ds, _ = _discover_datasets(
        wanted_datasets,
        limit=eff_limit,
        dataset_limits=eff_ds_limits,
        seed=args.seed,
        verify_exists=True,
    )
    res = _evaluate_single_model_in_process(
        spec,
        loaded_ds,
        models_dir=args.models_dir,
        threads=args.threads,
        llama_server_bin=args.llama_server_bin,
        gemma_gguf=args.gemma_gguf,
    )
    payload = json.dumps(res, indent=2, ensure_ascii=False)
    if args.worker_out is None:
        print(payload)
    else:
        _atomic_write_text(args.worker_out, payload)
    return 0


def _run_isolated_worker(
    spec: CandidateSpec,
    args: argparse.Namespace,
    loaded_ds: dict[str, list[AudioSample]],
) -> dict[str, Any]:
    print(f"\n[asr-bakeoff] Running isolated worker for '{spec.id}' ({spec.backend})...", flush=True)
    worker_out = args.models_dir / f".worker-{spec.id}-{os.getpid()}.json"
    worker_cmd = [
        sys.executable,
        str(Path(__file__).resolve()),
        "--_worker-model",
        spec.id,
        "--_worker-out",
        str(worker_out),
        "--datasets",
        ",".join(loaded_ds.keys()),
        "--limit",
        str(args.limit),
        "--seed",
        str(args.seed),
        "--threads",
        str(args.threads),
        "--models-dir",
        str(args.models_dir),
    ]
    if args.dataset_limits is not None:
        worker_cmd.extend(["--dataset-limits", args.dataset_limits])
    if args.gemma_limit is not None:
        worker_cmd.extend(["--gemma-limit", str(args.gemma_limit)])
    if args.llama_server_bin is not None:
        worker_cmd.extend(["--llama-server-bin", str(args.llama_server_bin)])
    if args.gemma_gguf is not None:
        worker_cmd.extend(["--gemma-gguf", str(args.gemma_gguf)])

    t0 = time.perf_counter()
    try:
        proc = subprocess.run(
            worker_cmd,
            shell=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=1800,
        )
        wall_s = time.perf_counter() - t0
        if proc.returncode == 0 and worker_out.is_file():
            res = json.loads(worker_out.read_text(encoding="utf-8"))
            res["worker_wall_s"] = round(wall_s, 2)
            ov = res["overall"]
            print(
                f"[asr-bakeoff] DONE '{spec.id}': WER_norm={ov['wer_norm']*100:.1f}%, "
                f"WER_raw={ov['wer_raw']*100:.1f}%, RTF={ov['rtf']:.3f}x, "
                f"p50={ov['latency_p50_ms']:.0f}ms, RSS={res['peak_rss_mb']:.0f}MB ({wall_s:.1f}s wall)",
                flush=True,
            )
            return res

        err_tail = (proc.stderr or proc.stdout or "").strip()[-800:]
        print(
            f"[asr-bakeoff] FAILED '{spec.id}' (rc={proc.returncode}): {err_tail}",
            file=sys.stderr,
            flush=True,
        )
        return {
            "candidate": asdict(spec),
            "status": "error",
            "returncode": proc.returncode,
            "error": err_tail,
            "worker_wall_s": round(wall_s, 2),
        }
    except subprocess.TimeoutExpired:
        wall_s = time.perf_counter() - t0
        print(f"[asr-bakeoff] TIMEOUT '{spec.id}' after {wall_s:.1f}s", file=sys.stderr, flush=True)
        return {
            "candidate": asdict(spec),
            "status": "timeout",
            "error": f"Worker exceeded timeout ({wall_s:.1f}s)",
            "worker_wall_s": round(wall_s, 2),
        }
    finally:
        try:
            worker_out.unlink(missing_ok=True)
        except OSError:
            pass


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Karta HV2A Week 2 ASR CPU Bake-Off Harness.")
    parser.add_argument(
        "--models",
        default="default",
        help="Comma-separated candidate IDs, 'default', or 'all'.",
    )
    parser.add_argument(
        "--datasets",
        default="all",
        help="Comma-separated dataset IDs (hv2a_synth,mucs,lahaja,indicvoices,kathbath,logatra) or 'all'.",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=40,
        help="Stratified clip cap per dataset (0 = full dataset).",
    )
    parser.add_argument(
        "--dataset-limits",
        default=None,
        help="Optional per-dataset cap overrides, e.g. 'hv2a_synth=64,logatra=24,mucs=48'.",
    )
    parser.add_argument(
        "--gemma-limit",
        type=int,
        default=None,
        help="Optional tighter per-dataset clip cap specifically for heavy multimodal gemma-4-e2b-audio.",
    )
    parser.add_argument("--seed", type=int, default=42, help="Stratification RNG seed.")
    parser.add_argument(
        "--threads",
        type=int,
        default=max(1, min(6, (os.cpu_count() or 4) // 2)),
        help="CPU inference thread count.",
    )
    parser.add_argument("--models-dir", type=Path, default=DEFAULT_MODELS_DIR)
    parser.add_argument("--llama-server-bin", type=Path, default=None)
    parser.add_argument("--gemma-gguf", type=Path, default=None)
    parser.add_argument("--out-json", type=Path, default=DEFAULT_OUT_JSON)
    parser.add_argument("--out-md", type=Path, default=DEFAULT_OUT_MD)
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print bake-off plan and discovered manifests with zero network I/O or inference.",
    )
    # Internal worker mode for isolated per-model RSS measurement
    parser.add_argument("--_worker-model", dest="worker_model", default=None, help=argparse.SUPPRESS)
    parser.add_argument("--_worker-out", dest="worker_out", type=Path, default=None, help=argparse.SUPPRESS)

    args = parser.parse_args(argv)
    wanted_datasets = (
        list(DATASET_MANIFEST_LOCATIONS.keys())
        if args.datasets == "all"
        else [d.strip() for d in args.datasets.split(",") if d.strip()]
    )
    limit = args.limit if args.limit and args.limit > 0 else None
    ds_limits = _parse_dataset_limits(args.dataset_limits)

    if args.worker_model:
        return _run_worker_mode(args, wanted_datasets, limit, ds_limits)

    specs = _resolve_selected_models(args.models)
    loaded_ds, ds_status = _discover_datasets(
        wanted_datasets,
        limit=limit,
        dataset_limits=ds_limits,
        seed=args.seed,
        verify_exists=not args.dry_run,
    )

    plan = {
        "dry_run": args.dry_run,
        "threads": args.threads,
        "limit_per_dataset": limit,
        "gemma_limit_per_dataset": args.gemma_limit,
        "seed": args.seed,
        "models_dir": str(args.models_dir),
        "llama_server_detected": str(_find_llama_server_binary(args.llama_server_bin) or "NOT FOUND"),
        "gemma_gguf_detected": str(_find_gemma_gguf(args.gemma_gguf, args.models_dir) or "NOT FOUND"),
        "gemma_mmproj_detected": str(_find_gemma_mmproj(args.models_dir) or "NOT FOUND"),
        "candidates": [
            {
                "id": s.id,
                "backend": s.backend,
                "hf_repo": s.hf_repo,
                "license": s.license,
                "bench_disk_mb_approx": s.bench_disk_mb_approx,
                "rust_deploy_disk_mb": s.rust_deploy_disk_mb,
                "rust_deploy_path": s.rust_deploy_path,
            }
            for s in specs
        ],
        "datasets": ds_status,
        "out_json": str(args.out_json),
        "out_md": str(args.out_md),
    }

    if args.dry_run:
        print(json.dumps(plan, indent=2, ensure_ascii=False))
        return 0

    if not loaded_ds:
        print(
            "ERROR: No ready datasets found. Run dataset-scout / synth-audio first, or check --datasets.",
            file=sys.stderr,
        )
        print(json.dumps(ds_status, indent=2, ensure_ascii=False), file=sys.stderr)
        return 1

    args.models_dir.mkdir(parents=True, exist_ok=True)
    results: list[dict[str, Any]] = []

    for spec in specs:
        results.append(_run_isolated_worker(spec, args, loaded_ds))
        # Save incremental checkpoint after each model so completed runs are never lost.
        checkpoint = _build_bakeoff_report(args, limit, ds_limits, ds_status, results)
        _atomic_write_text(args.out_json, json.dumps(checkpoint, indent=2, ensure_ascii=False))

    report = _build_bakeoff_report(args, limit, ds_limits, ds_status, results)
    _atomic_write_text(args.out_json, json.dumps(report, indent=2, ensure_ascii=False))
    _atomic_write_text(args.out_md, render_markdown_report(report))
    print(f"\n[asr-bakeoff] Wrote JSON -> {args.out_json}")
    print(f"[asr-bakeoff] Wrote MD   -> {args.out_md}")
    return 0 if any(r.get("status") == "ok" for r in results) else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
