#!/usr/bin/env python3
"""Download external ASR and intent datasets referenced by Karta HV2A.

This script NEVER bundles or commits third-party audio or corpora into Git.
All downloads land under `bench/hv2a/data/` (gitignored).

Security properties:
- `--dry-run` performs zero network I/O and writes no files.
- HTTP archive downloads enforce HTTPS-only URLs with SSRF / private-IP checks
  on every redirect hop and atomic `.part` -> final writes.
- Tar extraction enforces strict Tar-Slip protection (rejects absolute paths,
  Windows drive prefixes, `..` traversal, symlinks, hardlinks, and device nodes).
- Audio datasets are normalized to 16 kHz mono PCM16 `.wav` + normalized
  `manifest.jsonl` (`id`, `audio_path`, `text`, `duration_s`, `language`,
  `dataset`, `split`, `speaker_id`), with SHA-256 receipts.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import ipaddress
import json
import math
import os
import posixpath
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import urllib.parse
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

HV2A_ROOT = Path(__file__).resolve().parent.parent
MANIFEST_PATH = HV2A_ROOT / "manifests" / "datasets.json"
DEFAULT_DATA_DIR = HV2A_ROOT / "data"
TARGET_SAMPLE_RATE = 16_000
MAX_REDIRECTS = 5
DOWNLOAD_CHUNK_BYTES = 1024 * 1024


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(DOWNLOAD_CHUNK_BYTES), b""):
            h.update(chunk)
    return h.hexdigest()


def atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        with tmp.open("wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def atomic_write_text(path: Path, text: str) -> None:
    atomic_write_bytes(path, text.encode("utf-8"))


def load_manifest(manifest_path: Path = MANIFEST_PATH) -> dict[str, Any]:
    with manifest_path.open("r", encoding="utf-8") as f:
        return json.load(f)


def safe_id_stem(raw_id: str, fallback_idx: int) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", raw_id.strip()).strip("._-")
    if not cleaned or cleaned in {".", ".."}:
        return f"clip_{fallback_idx:06d}"
    return cleaned[:120]


def validate_https_url(url: str, resolve_dns: bool = True) -> urllib.parse.ParseResult:
    """Validate that a download URL is strictly HTTPS and does not target local/private hosts."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme.lower() != "https":
        raise ValueError(f"Refusing non-HTTPS URL: {url!r}")
    host = parsed.hostname
    if not host:
        raise ValueError(f"URL is missing a hostname: {url!r}")
    host_lower = host.lower().rstrip(".")
    if host_lower in {"localhost", "localhost.localdomain"} or host_lower.endswith(
        (".local", ".internal", ".localhost")
    ):
        raise ValueError(f"Refusing local/internal hostname: {host!r}")

    def _check_ip(ip_str: str) -> None:
        addr = ipaddress.ip_address(ip_str)
        if (
            not addr.is_global
            or addr.is_private
            or addr.is_loopback
            or addr.is_link_local
            or addr.is_multicast
            or addr.is_reserved
            or addr.is_unspecified
        ):
            raise ValueError(f"Refusing non-public IP address {ip_str!r} for host {host!r}")

    try:
        _check_ip(host_lower)
    except ValueError as exc:
        if "Refusing non-public IP" in str(exc):
            raise
        # Hostname is not a literal IP; resolve DNS when performing live requests.
        if resolve_dns:
            infos = socket.getaddrinfo(host, parsed.port or 443, type=socket.SOCK_STREAM)
            if not infos:
                raise ValueError(f"Could not resolve hostname: {host!r}")
            for _, _, _, _, sockaddr in infos:
                _check_ip(str(sockaddr[0]))
    return parsed


def atomic_https_download(url: str, dest: Path, timeout_s: int = 60) -> Path:
    """Download an HTTPS URL atomically via `.part`, validating every redirect hop."""
    import requests  # type: ignore

    dest.parent.mkdir(parents=True, exist_ok=True)
    part_path = dest.with_name(f"{dest.name}.part")
    current_url = url

    session = requests.Session()
    session.headers.update({"User-Agent": "Karta-HV2A-DatasetScout/1.1"})
    try:
        resp = None
        for _ in range(MAX_REDIRECTS + 1):
            validate_https_url(current_url, resolve_dns=True)
            resp = session.get(current_url, stream=True, timeout=timeout_s, allow_redirects=False)
            if resp.status_code in {301, 302, 303, 307, 308}:
                location = resp.headers.get("Location")
                resp.close()
                if not location:
                    raise RuntimeError(f"Redirect without Location header from {current_url}")
                current_url = urllib.parse.urljoin(current_url, location)
                continue
            break
        else:
            raise RuntimeError(f"Too many redirects (> {MAX_REDIRECTS}) downloading {url}")

        assert resp is not None
        resp.raise_for_status()
        with part_path.open("wb") as out_f:
            for chunk in resp.iter_content(chunk_size=DOWNLOAD_CHUNK_BYTES):
                if chunk:
                    out_f.write(chunk)
            out_f.flush()
            os.fsync(out_f.fileno())
        resp.close()
        os.replace(part_path, dest)
        return dest
    except Exception:
        part_path.unlink(missing_ok=True)
        raise
    finally:
        session.close()


def validate_tar_member_path(member_name: str, extract_root: Path) -> Path:
    """Validate a tar member path against Tar-Slip, absolute paths, and Windows drive injection."""
    if not member_name or "\x00" in member_name:
        raise ValueError(f"Invalid tar member name: {member_name!r}")
    if member_name.startswith(("/", "\\")):
        raise ValueError(f"Refusing absolute tar member path: {member_name!r}")

    win_path = PureWindowsPath(member_name)
    posix_path = PurePosixPath(member_name.replace("\\", "/"))
    if win_path.drive or win_path.is_absolute() or posix_path.is_absolute():
        raise ValueError(f"Refusing absolute/drive-qualified tar member path: {member_name!r}")

    parts = [p for p in posix_path.parts if p not in ("", ".")]
    if not parts:
        return extract_root.resolve()
    if any(p == ".." or ":" in p for p in parts):
        raise ValueError(f"Refusing traversal/drive segment in tar member: {member_name!r}")

    root_resolved = extract_root.resolve()
    target = (root_resolved.joinpath(*parts)).resolve()
    if not target.is_relative_to(root_resolved):
        raise ValueError(f"Tar member escapes extraction root: {member_name!r}")
    return target


def safe_extract_tar_gz(archive_path: Path, extract_dir: Path) -> list[Path]:
    """Safely extract regular files and directories from a `.tar.gz` archive (anti Tar-Slip)."""
    extract_dir.mkdir(parents=True, exist_ok=True)
    root_resolved = extract_dir.resolve()
    extracted_files: list[Path] = []

    with tarfile.open(archive_path, mode="r:gz") as tf:
        members = tf.getmembers()
        # First pass: validate EVERY member before writing anything to disk.
        validated: list[tuple[tarfile.TarInfo, Path]] = []
        for member in members:
            if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                raise ValueError(
                    f"Refusing unsafe tar member type ({member.type!r}): {member.name!r}"
                )
            if not (member.isdir() or member.isfile()):
                raise ValueError(f"Refusing unsupported tar member: {member.name!r}")
            dest = validate_tar_member_path(member.name, root_resolved)
            validated.append((member, dest))

        # Second pass: extract only directories and regular files (no raw extractall).
        for member, dest in validated:
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            src = tf.extractfile(member)
            if src is None:
                continue
            tmp = dest.with_name(f".{dest.name}.{os.getpid()}.part")
            try:
                with src, tmp.open("wb") as out_f:
                    shutil.copyfileobj(src, out_f, length=DOWNLOAD_CHUNK_BYTES)
                os.replace(tmp, dest)
                extracted_files.append(dest)
            except Exception:
                tmp.unlink(missing_ok=True)
                raise

    return extracted_files


def _probe_existing_16k_mono_wav(dest_wav: Path) -> float | None:
    if not dest_wav.exists() or dest_wav.stat().st_size < 44:
        return None
    try:
        import soundfile as sf  # type: ignore

        info = sf.info(str(dest_wav))
        if info.samplerate == TARGET_SAMPLE_RATE and info.channels == 1 and info.frames > 0:
            return round(info.frames / float(TARGET_SAMPLE_RATE), 4)
    except Exception:
        return None
    return None


def _convert_with_ffmpeg(src_path: Path, dest_wav: Path) -> float:
    import soundfile as sf  # type: ignore

    tmp_wav = dest_wav.with_name(f".{dest_wav.stem}.{os.getpid()}.tmp.wav")
    try:
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                str(src_path),
                "-ac",
                "1",
                "-ar",
                str(TARGET_SAMPLE_RATE),
                "-c:a",
                "pcm_s16le",
                str(tmp_wav),
            ],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=60,
        )
        info = sf.info(str(tmp_wav))
        if info.frames <= 0:
            raise ValueError(f"ffmpeg produced empty audio for {src_path}")
        os.replace(tmp_wav, dest_wav)
        return round(info.frames / float(TARGET_SAMPLE_RATE), 4)
    except Exception:
        tmp_wav.unlink(missing_ok=True)
        raise


def normalize_to_wav_16k_mono(
    source: bytes | Path | tuple[Any, int],
    dest_wav: Path,
    source_hint: str = ".audio",
) -> float:
    """Decode audio (bytes, file path, or `(array, sr)`), convert to 16 kHz mono PCM16 WAV atomically."""
    existing = _probe_existing_16k_mono_wav(dest_wav)
    if existing is not None:
        return existing

    import numpy as np  # type: ignore
    import soundfile as sf  # type: ignore
    from scipy.signal import resample_poly  # type: ignore

    dest_wav.parent.mkdir(parents=True, exist_ok=True)

    data = None
    sr = 0
    try:
        if isinstance(source, tuple):
            arr, sr = source
            data = np.asarray(arr, dtype=np.float32)
            if data.ndim == 1:
                data = data[:, None]
        elif isinstance(source, Path):
            data, sr = sf.read(str(source), dtype="float32", always_2d=True)
        elif isinstance(source, (bytes, bytearray, memoryview)):
            data, sr = sf.read(io.BytesIO(bytes(source)), dtype="float32", always_2d=True)
        else:
            raise TypeError(f"Unsupported audio source type: {type(source)!r}")
    except Exception:
        # Fallback to ffmpeg without shell=True for codecs libsndfile cannot decode.
        if isinstance(source, Path):
            return _convert_with_ffmpeg(source, dest_wav)
        if isinstance(source, (bytes, bytearray, memoryview)):
            suffix = Path(source_hint).suffix or ".bin"
            with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tf:
                tf.write(bytes(source))
                tmp_src = Path(tf.name)
            try:
                return _convert_with_ffmpeg(tmp_src, dest_wav)
            finally:
                tmp_src.unlink(missing_ok=True)
        raise

    if data is None or data.size == 0 or sr <= 0:
        raise ValueError("Decoded audio buffer is empty or has invalid sample rate.")

    mono = data.mean(axis=1) if data.shape[1] > 1 else data[:, 0]
    if sr != TARGET_SAMPLE_RATE:
        g = math.gcd(TARGET_SAMPLE_RATE, int(sr))
        mono = resample_poly(mono, TARGET_SAMPLE_RATE // g, int(sr) // g).astype(np.float32)

    mono = np.clip(mono, -1.0, 1.0)
    tmp_wav = dest_wav.with_name(f".{dest_wav.stem}.{os.getpid()}.tmp.wav")
    try:
        sf.write(str(tmp_wav), mono, TARGET_SAMPLE_RATE, subtype="PCM_16", format="WAV")
        os.replace(tmp_wav, dest_wav)
    except Exception:
        tmp_wav.unlink(missing_ok=True)
        raise

    return round(len(mono) / float(TARGET_SAMPLE_RATE), 4)


def write_normalized_manifest(manifest_path: Path, rows: list[dict[str, Any]]) -> str:
    """Atomically write normalized ASR `manifest.jsonl` and return its SHA-256."""
    required_keys = (
        "id",
        "audio_path",
        "text",
        "duration_s",
        "language",
        "dataset",
        "split",
        "speaker_id",
    )
    lines: list[str] = []
    for row in rows:
        ordered = {k: row[k] for k in required_keys}
        lines.append(json.dumps(ordered, ensure_ascii=False))
    payload = ("\n".join(lines) + "\n") if lines else ""
    atomic_write_text(manifest_path, payload)
    return sha256_file(manifest_path)


def _is_gated_error(exc: Exception) -> bool:
    cls_name = type(exc).__name__
    msg = str(exc).lower()
    return (
        cls_name in {"GatedRepoError", "HfHubHTTPError"}
        and ("gated" in msg or "403" in msg or "401" in msg or "cannot access gated repo" in msg)
    ) or "gated repo" in msg or "403 client error" in msg


def _gated_result(entry: dict[str, Any], detail: str = "") -> dict[str, Any]:
    repo_id = entry["repo_id"]
    access_url = entry.get("upstream_url") or f"https://huggingface.co/datasets/{repo_id}"
    return {
        "id": entry["id"],
        "status": "gated_access_required",
        "repo_id": repo_id,
        "access_url": access_url,
        "http_status": 403,
        "gated": True,
        "reason": (
            f"Hugging Face gated dataset terms for '{repo_id}' are not accepted for the active account. "
            f"Visit {access_url}, accept the dataset terms, ensure `hf auth login` is active, and re-run."
        ),
        "detail": detail[:300] if detail else None,
    }


def _decode_class_labels(row: dict[str, Any], features: Any) -> dict[str, Any]:
    """Convert Hugging Face ClassLabel integer fields (e.g. MASSIVE `intent`, `scenario`) to strings."""
    out = dict(row)
    if not features:
        return out
    for col, feat in features.items():
        if col in out and hasattr(feat, "int2str") and isinstance(out[col], int):
            try:
                out[col] = feat.int2str(out[col])
            except Exception:
                pass
    return out


def _download_massive_from_s3_fallback(
    entry: dict[str, Any], out_dir: Path, limit: int | None
) -> dict[str, Any]:
    url = entry["fallback_archive_url"]
    archive_dest = out_dir / "amazon-massive-dataset-1.1.tar.gz"
    if not archive_dest.exists():
        atomic_https_download(url, archive_dest)
    extract_dir = out_dir / "_s3_extracted"
    safe_extract_tar_gz(archive_dest, extract_dir)
    hi_files = list(extract_dir.rglob("hi-IN.jsonl"))
    if not hi_files:
        raise FileNotFoundError("hi-IN.jsonl not found in MASSIVE archive")
    src_jsonl = hi_files[0]

    by_split: dict[str, list[dict[str, Any]]] = {"train": [], "validation": [], "test": []}
    all_rows: list[dict[str, Any]] = []
    with src_jsonl.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            part = row.get("partition", "train")
            split_name = "validation" if part == "dev" else part
            if split_name in by_split:
                if limit is None or len(by_split[split_name]) < limit:
                    by_split[split_name].append(row)
                    all_rows.append(row)

    saved: list[dict[str, Any]] = []
    for split_name in entry.get("splits", ["train", "validation", "test"]):
        rows = by_split.get(split_name, [])
        target = out_dir / f"{split_name}.jsonl"
        atomic_write_text(
            target, "\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + ("\n" if rows else "")
        )
        saved.append({"split": split_name, "path": str(target), "rows": len(rows), "sha256": sha256_file(target)})

    combined = out_dir / "data" / "hi-IN.jsonl"
    atomic_write_text(
        combined, "\n".join(json.dumps(r, ensure_ascii=False) for r in all_rows) + ("\n" if all_rows else "")
    )
    saved.append({"split": "all", "path": str(combined), "rows": len(all_rows), "sha256": sha256_file(combined)})
    return {"id": entry["id"], "status": "downloaded", "source": "s3_fallback", "files": saved}


def download_hf_text_dataset(
    entry: dict[str, Any], out_dir: Path, limit: int | None
) -> dict[str, Any]:
    from datasets import load_dataset  # type: ignore

    repo_id = entry["repo_id"]
    subset = entry.get("subset")
    revision = entry.get("revision")
    splits = entry.get("splits", ["train", "validation", "test"])

    out_dir.mkdir(parents=True, exist_ok=True)
    saved: list[dict[str, Any]] = []
    combined_rows: list[dict[str, Any]] = []

    try:
        for split in splits:
            split_expr = f"{split}[:{limit}]" if limit else split
            if revision == "refs/convert/parquet" and subset:
                parquet_url = (
                    f"https://huggingface.co/datasets/{repo_id}/resolve/"
                    f"refs%2Fconvert%2Fparquet/{urllib.parse.quote(subset, safe='')}/"
                    f"{urllib.parse.quote(split, safe='')}/0000.parquet"
                )
                validate_https_url(parquet_url, resolve_dns=False)
                ds = load_dataset("parquet", data_files={split: parquet_url}, split=split_expr)
            else:
                load_kwargs: dict[str, Any] = {"split": split_expr}
                if revision:
                    load_kwargs["revision"] = revision
                ds = load_dataset(repo_id, subset, **load_kwargs)
            features = getattr(ds, "features", None)
            rows = [_decode_class_labels(dict(r), features) for r in ds]
            target = out_dir / f"{split}.jsonl"
            atomic_write_text(
                target,
                "\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + ("\n" if rows else ""),
            )
            saved.append(
                {"split": split, "path": str(target), "rows": len(rows), "sha256": sha256_file(target)}
            )
            combined_rows.extend(rows)
    except Exception:
        if entry["id"] == "massive" and entry.get("fallback_archive_url"):
            return _download_massive_from_s3_fallback(entry, out_dir, limit)
        raise

    if entry["id"] == "massive":
        combined = out_dir / "data" / "hi-IN.jsonl"
        atomic_write_text(
            combined,
            "\n".join(json.dumps(r, ensure_ascii=False) for r in combined_rows)
            + ("\n" if combined_rows else ""),
        )
        saved.append(
            {
                "split": "all",
                "path": str(combined),
                "rows": len(combined_rows),
                "sha256": sha256_file(combined),
            }
        )

    return {"id": entry["id"], "status": "downloaded", "files": saved}


def _preflight_gated_hf_dataset(entry: dict[str, Any], repo_id: str) -> tuple[list[str], dict[str, Any] | None]:
    """Return `(parquet_siblings, gated_error_result_or_none)` before streaming shards."""
    parquet_siblings: list[str] = []
    try:
        from huggingface_hub import HfApi  # type: ignore

        info = HfApi().dataset_info(repo_id)
        parquet_siblings = sorted(
            s.rfilename for s in (info.siblings or []) if s.rfilename.endswith(".parquet")
        )
        if entry.get("gated") and parquet_siblings:
            from huggingface_hub import hf_hub_url  # type: ignore
            from huggingface_hub.utils import build_hf_headers  # type: ignore
            import requests  # type: ignore

            probe_url = hf_hub_url(repo_id=repo_id, filename=parquet_siblings[0], repo_type="dataset")
            r = requests.head(probe_url, headers=build_hf_headers(), timeout=20, allow_redirects=False)
            if r.status_code in {401, 403}:
                return parquet_siblings, _gated_result(
                    entry,
                    detail=f"HEAD {parquet_siblings[0]} returned HTTP {r.status_code} ({r.headers.get('X-Error-Code', '')})",
                )
    except Exception as exc:
        if _is_gated_error(exc):
            return parquet_siblings, _gated_result(entry, detail=str(exc))
    return parquet_siblings, None


def _find_audio_column(container: Any, preferred: str | None) -> str | None:
    if preferred and preferred in container:
        return preferred
    for cand in ("audio_filepath", "audio", "speech", "wav"):
        if cand in container:
            return cand
    return None


def _extract_audio_to_wav(audio_obj: Any, wav_dest: Path) -> float | None:
    if not isinstance(audio_obj, dict):
        return None
    if audio_obj.get("bytes"):
        return normalize_to_wav_16k_mono(
            audio_obj["bytes"],
            wav_dest,
            source_hint=str(audio_obj.get("path") or ".wav"),
        )
    if audio_obj.get("array") is not None and audio_obj.get("sampling_rate"):
        return normalize_to_wav_16k_mono(
            (audio_obj["array"], int(audio_obj["sampling_rate"])),
            wav_dest,
        )
    if audio_obj.get("path") and Path(str(audio_obj["path"])).exists():
        return normalize_to_wav_16k_mono(Path(str(audio_obj["path"])), wav_dest)
    return None


def download_hf_audio_dataset(
    entry: dict[str, Any], out_dir: Path, limit: int | None
) -> dict[str, Any]:
    from datasets import Audio, load_dataset  # type: ignore

    repo_id = entry["repo_id"]
    subset = entry.get("subset")
    revision = entry.get("revision")
    splits = entry.get("splits", ["test"])
    audio_col_pref = entry.get("audio_column")
    text_col_pref = entry.get("text_column")
    speaker_col_pref = entry.get("speaker_column")
    id_col_pref = entry.get("id_column")
    default_lang = str(entry.get("language") or "hi")

    parquet_siblings, gated_err = _preflight_gated_hf_dataset(entry, repo_id)
    if gated_err is not None:
        return gated_err

    out_dir.mkdir(parents=True, exist_ok=True)
    wavs_dir = out_dir / "wavs"
    wavs_dir.mkdir(parents=True, exist_ok=True)

    manifest_rows: list[dict[str, Any]] = []
    split_counts: dict[str, int] = {}
    seen_ids: set[str] = set()

    try:
        for split in splits:
            # Prefer matching split parquet shards so we avoid scanning unrelated language subsets.
            matched_shards = [
                p
                for p in parquet_siblings
                if (subset and p.startswith(f"{subset}/{split}-"))
                or (not subset and (p.startswith(f"data/{split}-") or p.startswith(f"{split}-")))
            ]
            if matched_shards and not revision:
                shard_urls = [f"hf://datasets/{repo_id}/{p}" for p in matched_shards]
                ds = load_dataset("parquet", data_files={split: shard_urls}, split=split, streaming=True)
            else:
                load_kwargs: dict[str, Any] = {"split": split, "streaming": True}
                if revision:
                    load_kwargs["revision"] = revision
                ds = load_dataset(repo_id, subset, **load_kwargs)

            features = getattr(ds, "features", None) or {}
            audio_col = _find_audio_column(features, audio_col_pref)
            if audio_col:
                ds = ds.cast_column(audio_col, Audio(decode=False))

            count = 0
            for idx, row in enumerate(ds):
                if limit is not None and count >= limit:
                    break

                a_col = audio_col or _find_audio_column(row, None)
                if a_col is None or row.get(a_col) is None:
                    continue

                text = next(
                    (
                        str(row[cand]).strip()
                        for cand in (text_col_pref, "text", "normalized", "verbatim", "sentence", "transcript")
                        if cand and row.get(cand)
                    ),
                    "",
                )
                if not text:
                    continue

                raw_id = next(
                    (
                        str(row[cand])
                        for cand in (id_col_pref, "id", "fname", "utt_id")
                        if cand and row.get(cand) is not None
                    ),
                    None,
                )
                # Include zero-padded row index so segmented clips sharing `fname` never collide.
                rec_id = (
                    f"{entry['id']}_{split}_{idx:05d}_{safe_id_stem(raw_id, idx)}"
                    if raw_id
                    else f"{entry['id']}_{split}_{idx:05d}"
                )
                if rec_id in seen_ids:
                    rec_id = f"{rec_id}_{count:05d}"
                seen_ids.add(rec_id)
                wav_rel = f"wavs/{rec_id}.wav"

                dur = _extract_audio_to_wav(row[a_col], out_dir / wav_rel)
                if dur is None:
                    continue

                speaker_val = next(
                    (
                        str(row[cand])
                        for cand in (speaker_col_pref, "speaker_id", "sp_id", "speaker")
                        if cand and row.get(cand) is not None
                    ),
                    "unknown",
                )
                lang_val = str(row.get("lang") or row.get("language") or default_lang)
                manifest_rows.append(
                    {
                        "id": rec_id,
                        "audio_path": wav_rel,
                        "text": text,
                        "duration_s": dur,
                        "language": lang_val,
                        "dataset": entry["id"],
                        "split": split,
                        "speaker_id": speaker_val,
                    }
                )
                count += 1
            split_counts[split] = count
    except Exception as exc:
        if _is_gated_error(exc):
            return _gated_result(entry, detail=str(exc))
        raise

    manifest_path = out_dir / "manifest.jsonl"
    manifest_sha = write_normalized_manifest(manifest_path, manifest_rows)
    return {
        "id": entry["id"],
        "status": "downloaded",
        "manifest_path": str(manifest_path),
        "manifest_sha256": manifest_sha,
        "rows": len(manifest_rows),
        "splits": split_counts,
        "audio_dir": str(wavs_dir),
    }


def _read_kaldi_kv_files(paths: list[Path], *, allow_tab: bool = False, require_value: bool = False) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for p in paths:
        if not p.is_file():
            continue
        for raw_line in p.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw_line.strip()
            if not line:
                continue
            parts = line.split("\t", maxsplit=1) if (allow_tab and "\t" in line) else line.split(maxsplit=1)
            if len(parts) != 2:
                continue
            val = parts[1].strip()
            if require_value and not val:
                continue
            mapping[parts[0].strip()] = val
    return mapping


def _parse_mucs_extracted(extract_dir: Path) -> list[dict[str, Any]]:
    """Discover `(id, src_audio, text, speaker_id)` pairs inside extracted MUCS 2021 / Kaldi dirs."""
    # Strategy 1: Kaldi transcripts/text + wav.scp + optional utt2spk (standard OpenSLR 104 layout)
    text_files = sorted(extract_dir.rglob("text"))
    wav_scps = sorted(extract_dir.rglob("wav.scp"))
    audio_index: dict[str, Path] = {}
    for ext in ("*.wav", "*.flac", "*.mp3", "*.ogg"):
        for p in extract_dir.rglob(ext):
            audio_index[p.stem] = p
            audio_index[p.name] = p

    def _resolve_audio(utt_id: str, scp_val: str | None) -> Path | None:
        if scp_val:
            cand_raw = scp_val.strip().strip('"').strip("'")
            win_cand = PureWindowsPath(cand_raw)
            parts = PurePosixPath(cand_raw.replace("\\", "/")).parts
            if (
                parts
                and not win_cand.drive
                and not win_cand.is_absolute()
                and not any(p == ".." or ":" in p for p in parts)
            ):
                rel = Path(*parts)
                for base in (extract_dir, *(p.parent for p in wav_scps)):
                    direct = (base / rel).resolve()
                    if direct.is_relative_to(extract_dir.resolve()) and direct.is_file():
                        return direct
            by_name = audio_index.get(Path(cand_raw).name) or audio_index.get(Path(cand_raw).stem)
            if by_name:
                return by_name
        return audio_index.get(utt_id)

    utt2text = _read_kaldi_kv_files(text_files, require_value=True)
    utt2spk = _read_kaldi_kv_files(sorted(extract_dir.rglob("utt2spk")))
    utt2wav = _read_kaldi_kv_files(wav_scps)

    # Strategy 2: OpenSLR 104 `transcription.txt` (tab or space separated `<utt_id> <text>`)
    if not utt2text:
        utt2text = _read_kaldi_kv_files(
            sorted(extract_dir.rglob("transcription*.txt")), allow_tab=True, require_value=True
        )

    items: list[dict[str, Any]] = []
    for utt_id in sorted(utt2text.keys()):
        audio_file = _resolve_audio(utt_id, utt2wav.get(utt_id))
        if audio_file is None:
            continue
        spk = utt2spk.get(utt_id) or (utt_id.split("_")[0] if "_" in utt_id else "unknown")
        items.append(
            {
                "id": utt_id,
                "src_audio": audio_file,
                "text": utt2text[utt_id],
                "speaker_id": spk,
            }
        )
    return items


def _select_strided_slice(items: list[Any], limit: int | None) -> list[Any]:
    """Deterministically sample `limit` evenly spaced items across the corpus for speaker diversity."""
    if limit is None or len(items) <= limit:
        return items
    if limit == 1:
        return [items[0]]
    step = (len(items) - 1) / float(limit - 1)
    indices = [round(i * step) for i in range(limit)]
    # Guarantee uniqueness while preserving deterministic order.
    seen: set[int] = set()
    chosen: list[Any] = []
    for idx in indices:
        while idx in seen and idx + 1 < len(items):
            idx += 1
        if idx not in seen:
            seen.add(idx)
            chosen.append(items[idx])
    return chosen


def download_http_archive(
    entry: dict[str, Any],
    out_dir: Path,
    dry_run: bool,
    limit: int | None,
    prefer_hf_mirror: bool = False,
) -> dict[str, Any]:
    urls: list[str] = list(entry.get("urls", []))
    mirror_urls: list[str] = list(entry.get("mirror_urls", []))
    for u in [*urls, *mirror_urls]:
        validate_https_url(u, resolve_dns=False)

    hf_mirror = entry.get("hf_mirror")
    if prefer_hf_mirror and isinstance(hf_mirror, dict) and hf_mirror.get("repo_id"):
        mirror_entry = {
            **entry,
            "repo_id": hf_mirror["repo_id"],
            "manifest_file": hf_mirror["manifest_file"],
            "env_var": None,
        }
        return download_hf_manifest_audio(
            mirror_entry, out_dir, dry_run=dry_run, limit=limit, strided=True
        )

    if dry_run:
        return {
            "id": entry["id"],
            "status": "dry_run",
            "action": (
                f"Would fetch HTTPS archive(s) {urls} -> {out_dir}, safely extract with Tar-Slip "
                f"validation, normalize to 16 kHz mono WAV + manifest.jsonl (limit={limit})"
            ),
            "expected_bytes": entry.get("archive_bytes"),
            "hf_mirror_available": bool(hf_mirror),
            "gated": bool(entry.get("gated", False)),
        }

    out_dir.mkdir(parents=True, exist_ok=True)
    archive_files: list[dict[str, Any]] = []
    extract_dir = out_dir / "extracted"

    for url in urls:
        filename = PurePosixPath(urllib.parse.urlparse(url).path).name
        if not filename or "/" in filename or "\\" in filename or filename in {".", ".."}:
            raise ValueError(f"Unsafe archive filename derived from URL: {url!r}")
        dest = out_dir / filename
        expected_bytes = entry.get("archive_bytes")
        needs_download = not dest.exists() or (
            isinstance(expected_bytes, int) and expected_bytes > 0 and dest.stat().st_size != expected_bytes
        )
        if needs_download:
            candidates = [url, *mirror_urls]
            last_exc: Exception | None = None
            for cand in candidates:
                try:
                    atomic_https_download(cand, dest)
                    last_exc = None
                    break
                except Exception as exc:
                    last_exc = exc
            if last_exc is not None:
                raise last_exc

        archive_files.append(
            {
                "url": url,
                "path": str(dest),
                "bytes": dest.stat().st_size,
                "sha256": sha256_file(dest),
            }
        )
        if filename.endswith((".tar.gz", ".tgz")):
            marker = extract_dir / f".extracted_{filename}.ok"
            if not marker.exists():
                safe_extract_tar_gz(dest, extract_dir)
                atomic_write_text(marker, f"{archive_files[-1]['sha256']}\n")

    if entry.get("modality") != "audio":
        return {"id": entry["id"], "status": "downloaded", "files": archive_files}

    parsed_items = _parse_mucs_extracted(extract_dir)
    total_available = len(parsed_items)
    parsed_items = _select_strided_slice(parsed_items, limit)

    wavs_dir = out_dir / "wavs"
    wavs_dir.mkdir(parents=True, exist_ok=True)
    split_name = (entry.get("splits") or ["test"])[0]
    language = str(entry.get("language") or "hi-en")

    manifest_rows: list[dict[str, Any]] = []
    for idx, item in enumerate(parsed_items):
        rec_id = f"{entry['id']}_{safe_id_stem(item['id'], idx)}"
        wav_rel = f"wavs/{rec_id}.wav"
        dur = normalize_to_wav_16k_mono(item["src_audio"], out_dir / wav_rel)
        manifest_rows.append(
            {
                "id": rec_id,
                "audio_path": wav_rel,
                "text": item["text"],
                "duration_s": dur,
                "language": language,
                "dataset": entry["id"],
                "split": split_name,
                "speaker_id": item["speaker_id"],
            }
        )

    manifest_path = out_dir / "manifest.jsonl"
    manifest_sha = write_normalized_manifest(manifest_path, manifest_rows)
    return {
        "id": entry["id"],
        "status": "downloaded",
        "files": archive_files,
        "total_extracted_utterances": total_available,
        "rows": len(manifest_rows),
        "manifest_path": str(manifest_path),
        "manifest_sha256": manifest_sha,
        "audio_dir": str(wavs_dir),
    }


def _resolve_repo_relative_path(manifest_file: str, raw_rel: str) -> str:
    """Resolve a path relative to `manifest_file` inside a HF dataset repo without escaping repo root."""
    if not raw_rel or "\x00" in raw_rel or raw_rel.startswith(("/", "\\")):
        raise ValueError(f"Unsafe repo-relative audio path: {raw_rel!r}")

    win_raw = PureWindowsPath(raw_rel)
    if win_raw.drive or win_raw.is_absolute():
        raise ValueError(f"Refusing drive-qualified/absolute audio path: {raw_rel!r}")

    raw_posix = raw_rel.replace("\\", "/")
    if any(":" in seg for seg in PurePosixPath(raw_posix).parts):
        raise ValueError(f"Refusing drive/ADS colon segment in audio path: {raw_rel!r}")

    base_dir = posixpath.dirname(manifest_file.replace("\\", "/"))
    joined = posixpath.normpath(posixpath.join(base_dir, raw_posix))
    joined_parts = PurePosixPath(joined).parts
    if (
        not joined
        or joined in {".", ".."}
        or joined.startswith(("/", ".."))
        or "/../" in f"/{joined}/"
        or "\x00" in joined
        or PureWindowsPath(joined).drive
        or PureWindowsPath(joined).is_absolute()
        or any(seg == ".." or ":" in seg for seg in joined_parts)
    ):
        raise ValueError(f"Unsafe repo-relative audio path: {raw_rel!r} -> {joined!r}")
    return joined


def download_hf_manifest_audio(
    entry: dict[str, Any],
    out_dir: Path,
    dry_run: bool,
    limit: int | None,
    strided: bool = False,
) -> dict[str, Any]:
    env_var = entry.get("env_var")
    override_src = os.environ.get(env_var) if env_var else None
    repo_id = entry["repo_id"]
    manifest_file = entry["manifest_file"]

    if dry_run:
        if override_src:
            action = f"Would import local override from ${env_var} ({override_src}) -> {out_dir}"
        else:
            action = (
                f"Would fetch HF manifest '{repo_id}:{manifest_file}' and normalize audio to "
                f"16 kHz mono WAV + manifest.jsonl -> {out_dir} (limit={limit})"
            )
        return {
            "id": entry["id"],
            "status": "dry_run",
            "action": action,
            "gated": bool(entry.get("gated", False)),
            "override_env_var": env_var,
        }

    if override_src:
        return handle_manual_env(entry, out_dir, dry_run=False)

    from concurrent.futures import ThreadPoolExecutor
    from huggingface_hub import hf_hub_download  # type: ignore

    out_dir.mkdir(parents=True, exist_ok=True)
    raw_dir = out_dir / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    wavs_dir = out_dir / "wavs"
    wavs_dir.mkdir(parents=True, exist_ok=True)

    local_manifest = Path(
        hf_hub_download(
            repo_id=repo_id,
            repo_type="dataset",
            filename=manifest_file,
            local_dir=str(raw_dir),
        )
    )

    raw_rows: list[dict[str, Any]] = []
    with local_manifest.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            text = str(row.get("reference_text") or row.get("text") or "").strip()
            if text and row.get("audio_path"):
                raw_rows.append(row)

    total_available = len(raw_rows)
    raw_rows = _select_strided_slice(raw_rows, limit) if strided else (raw_rows[:limit] if limit is not None else raw_rows)

    repo_audio_rels = [
        _resolve_repo_relative_path(manifest_file, str(row["audio_path"])) for row in raw_rows
    ]

    raw_dir_resolved = raw_dir.resolve()

    def _fetch_one(rel: str) -> Path:
        parts = PurePosixPath(rel).parts
        if not parts or any(p in {"", ".", ".."} or ":" in p for p in parts):
            raise ValueError(f"Unsafe cached audio relative path: {rel!r}")
        local_candidate = (raw_dir_resolved.joinpath(*parts)).resolve()
        if not local_candidate.is_relative_to(raw_dir_resolved):
            raise ValueError(f"Audio path escapes raw cache directory: {rel!r} -> {local_candidate}")
        if local_candidate.is_file() and local_candidate.stat().st_size > 44:
            return local_candidate
        dl_path = Path(
            hf_hub_download(
                repo_id=repo_id,
                repo_type="dataset",
                filename=rel,
                local_dir=str(raw_dir_resolved),
            )
        ).resolve()
        if not dl_path.is_relative_to(raw_dir_resolved):
            raise ValueError(f"Downloaded audio escaped raw cache directory: {dl_path}")
        return dl_path

    with ThreadPoolExecutor(max_workers=6) as pool:
        downloaded_paths = list(pool.map(_fetch_one, repo_audio_rels))

    split_name = (entry.get("splits") or ["heldout"])[0]
    default_lang = str(entry.get("language") or "hi-en")
    manifest_rows: list[dict[str, Any]] = []

    for idx, (row, dl_audio) in enumerate(zip(raw_rows, downloaded_paths)):
        raw_id = str(row.get("id") or f"clip_{idx:04d}")
        rec_id = safe_id_stem(raw_id, idx)
        wav_rel = f"wavs/{rec_id}.wav"
        dur = normalize_to_wav_16k_mono(dl_audio, out_dir / wav_rel)

        # Clean multi-line captions/transcripts into normalized single-line text while keeping content.
        text = " ".join(str(row.get("reference_text") or row.get("text") or "").split())
        if entry["id"] == "mucs" and "_" in raw_id:
            parts = raw_id.split("_")
            source_val = parts[1] if len(parts) > 2 and parts[0] == "mucs2021" else parts[0]
        else:
            source_val = str(row.get("source") or row.get("speaker_id") or "unknown")
        lang_val = str(row.get("language") or default_lang)
        if row.get("code_mixed") and lang_val == "hi":
            lang_val = "hi-en"

        manifest_rows.append(
            {
                "id": rec_id,
                "audio_path": wav_rel,
                "text": text,
                "duration_s": dur,
                "language": lang_val,
                "dataset": entry["id"],
                "split": split_name,
                "speaker_id": source_val,
            }
        )

    manifest_path = out_dir / "manifest.jsonl"
    manifest_sha = write_normalized_manifest(manifest_path, manifest_rows)
    return {
        "id": entry["id"],
        "status": "downloaded",
        "repo_id": repo_id,
        "source_manifest": str(local_manifest),
        "source_manifest_sha256": sha256_file(local_manifest),
        "total_available_utterances": total_available,
        "rows": len(manifest_rows),
        "manifest_path": str(manifest_path),
        "manifest_sha256": manifest_sha,
        "audio_dir": str(wavs_dir),
    }


def download_huggingface_dataset(
    entry: dict[str, Any], out_dir: Path, dry_run: bool, limit: int | None
) -> dict[str, Any]:
    repo_id = entry["repo_id"]
    subset = entry.get("subset")
    splits = entry.get("splits", ["test"])
    gated = bool(entry.get("gated", False))
    modality = entry.get("modality", "text")

    if dry_run:
        export_desc = (
            "16 kHz mono WAV + normalized manifest.jsonl"
            if modality == "audio"
            else "JSONL split files"
        )
        return {
            "id": entry["id"],
            "status": "dry_run",
            "action": (
                f"Would download HuggingFace {modality} dataset '{repo_id}' "
                f"(subset={subset}, splits={splits}, limit={limit}) -> {out_dir} ({export_desc})"
            ),
            "gated": gated,
        }

    if modality == "audio":
        return download_hf_audio_dataset(entry, out_dir, limit)
    return download_hf_text_dataset(entry, out_dir, limit)


def handle_manual_env(entry: dict[str, Any], out_dir: Path, dry_run: bool) -> dict[str, Any]:
    env_var = entry["env_var"]
    source = os.environ.get(env_var)
    if dry_run:
        return {
            "id": entry["id"],
            "status": "dry_run",
            "action": f"Would import from ${env_var} ({source or 'NOT SET'}) -> {out_dir}",
        }

    if not source:
        return {
            "id": entry["id"],
            "status": "skipped",
            "reason": f"Environment variable {env_var} is not set. Set it to your local or authorized dataset path.",
        }

    src_path = Path(source)
    out_dir.mkdir(parents=True, exist_ok=True)
    if src_path.is_dir():
        shutil.copytree(src_path, out_dir, dirs_exist_ok=True)
        return {"id": entry["id"], "status": "copied", "source": str(src_path), "dest": str(out_dir)}
    if src_path.is_file():
        dest = out_dir / src_path.name
        shutil.copy2(src_path, dest)
        return {"id": entry["id"], "status": "copied", "path": str(dest), "sha256": sha256_file(dest)}

    raise FileNotFoundError(f"{env_var} points to missing path: {source}")


def _dispatch_dataset_download(
    entry: dict[str, Any], target: Path, args: argparse.Namespace
) -> dict[str, Any]:
    stype = entry["source_type"]
    try:
        if stype == "huggingface_dataset":
            return download_huggingface_dataset(entry, target, args.dry_run, args.limit)
        if stype == "http_archive":
            return download_http_archive(
                entry, target, args.dry_run, args.limit, prefer_hf_mirror=args.prefer_hf_mirror
            )
        if stype == "huggingface_manifest_audio":
            return download_hf_manifest_audio(entry, target, args.dry_run, args.limit)
        if stype == "manual_env":
            return handle_manual_env(entry, target, args.dry_run)
        return {"id": entry["id"], "status": "error", "error": f"Unknown source_type: {stype}"}
    except Exception as exc:  # noqa: BLE001
        return {"id": entry["id"], "status": "error", "error": str(exc)}


def _update_download_receipt(out_dir: Path, results: list[dict[str, Any]]) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    receipt_path = out_dir / "download_receipt.json"
    merged: dict[str, dict[str, Any]] = {}
    if receipt_path.exists():
        try:
            prev = json.loads(receipt_path.read_text(encoding="utf-8"))
            if isinstance(prev, list):
                for item in prev:
                    if isinstance(item, dict) and "id" in item:
                        merged[str(item["id"])] = item
        except Exception:
            pass
    for item in results:
        if "id" in item:
            merged[str(item["id"])] = item
    atomic_write_text(receipt_path, json.dumps(list(merged.values()), indent=2) + "\n")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Download Karta HV2A third-party datasets.")
    parser.add_argument(
        "--dataset",
        default="all",
        help="Comma-separated dataset ids from manifests/datasets.json (or 'all').",
    )
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_DATA_DIR)
    parser.add_argument("--limit", type=int, default=None, help="Optional row cap per split/dataset.")
    parser.add_argument(
        "--prefer-hf-mirror",
        action="store_true",
        help="Use configured Hugging Face CDN mirror for HTTP archives when direct mirrors are slow.",
    )
    parser.add_argument("--dry-run", action="store_true", help="Print download plan without network I/O.")
    args = parser.parse_args(argv)

    if args.limit is not None and args.limit <= 0:
        print("--limit must be a positive integer.", file=sys.stderr)
        return 2

    manifest = load_manifest()
    entries = manifest["datasets"]
    if args.dataset != "all":
        wanted = {x.strip() for x in args.dataset.split(",") if x.strip()}
        entries = [e for e in entries if e["id"] in wanted]
        if not entries:
            valid = ", ".join(e["id"] for e in manifest["datasets"])
            print(f"Unknown dataset '{args.dataset}'. Valid options: all, {valid}", file=sys.stderr)
            return 1

    results = [_dispatch_dataset_download(entry, args.out_dir / entry["target_dir"], args) for entry in entries]
    print(json.dumps({"dry_run": args.dry_run, "out_dir": str(args.out_dir), "results": results}, indent=2))

    if not args.dry_run:
        _update_download_receipt(args.out_dir, results)

    return 1 if any(r.get("status") == "error" for r in results) else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
