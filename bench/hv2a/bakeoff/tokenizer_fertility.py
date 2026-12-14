#!/usr/bin/env python3
"""
HV2A Week 2 — Hinglish vs. Devanagari-Mix Tokenizer Fertility Benchmark.

Measures tokenizer fertility (tokens/utterance, tokens/word, tokens/char, and
Devanagari-to-Romanized inflation ratio) on `hv2a_text_intents_v0.jsonl` across
Karta's Week 2 local LLM candidates:
  - LFM3-1.7B (`LiquidAI/LFM3-1.7B` / `LFM3-1.7B-Q4_K_M.gguf`)
  - Llama 3.2 3B (`unsloth/Llama-3.2-3B-Instruct` / `Llama-3.2-3B-Instruct-Q4_K_M.gguf`)
  - Gemma 4 E2B (`google/gemma-4-E2B-it` / `gemma-4-E2B-it-Q4_0.gguf`)

Supports two exact tokenization backends:
  1. `llama-server` (default when local GGUF + llama-server binary are available):
     Queries the exact runtime GGUF tokenizer via loopback HTTP `POST /tokenize`
     with per-launch `LLAMA_ARG_API_KEY` authentication (100% ungated & runtime-exact).
  2. `hf` (Hugging Face `tokenizers` library):
     Downloads/loads `tokenizer.json` via HTTPS from ungated Hugging Face repos.

License: Apache-2.0 (see karta/LICENSE).
"""

from __future__ import annotations

import argparse
import dataclasses
import ipaddress
import json
import math
import os
import re
import secrets
import socket
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

HV2A_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MANIFEST = HV2A_ROOT / "manifests" / "hv2a_text_intents_v0.jsonl"
DEFAULT_BIN_DIR = HV2A_ROOT / "data" / "bin"
DEFAULT_MODELS_DIR = HV2A_ROOT / "data" / "models"
DEFAULT_OUT_JSON = DEFAULT_MODELS_DIR / "tokenizer-fertility-results.json"

DEVANAGARI_CHAR_RE = re.compile(r"[\u0900-\u097F]")
WORD_RE = re.compile(r"\S+")


@dataclasses.dataclass(frozen=True)
class TokenizerCandidate:
    id: str
    display_name: str
    hf_tokenizer_repo: str
    gguf_filename: str
    license_badge: str
    notes: str = ""


DEFAULT_CANDIDATES: tuple[TokenizerCandidate, ...] = (
    TokenizerCandidate(
        id="lfm3-1.7b",
        display_name="LFM3-1.7B",
        hf_tokenizer_repo="LiquidAI/LFM3-1.7B",
        gguf_filename="LFM3-1.7B-Q4_K_M.gguf",
        license_badge="LFM Open License v1.0 (custom)",
        notes="Shared tokenizer across Q4_K_M, QAD-Q4_0, and Q8_0 GGUFs.",
    ),
    TokenizerCandidate(
        id="llama-3.2-3b",
        display_name="Llama 3.2 3B Instruct",
        hf_tokenizer_repo="unsloth/Llama-3.2-3B-Instruct",
        gguf_filename="Llama-3.2-3B-Instruct-Q4_K_M.gguf",
        license_badge="Llama 3.2 Community License (custom)",
        notes="Upstream meta-llama repo is gated; GGUF /tokenize and unsloth mirror are ungated.",
    ),
    TokenizerCandidate(
        id="gemma-4-e2b",
        display_name="Gemma 4 E2B IT",
        hf_tokenizer_repo="google/gemma-4-E2B-it",
        gguf_filename="gemma-4-E2B-it-Q4_0.gguf",
        license_badge="Apache-2.0 (OSI)",
        notes="Multimodal any-to-any 256k SentencePiece vocabulary.",
    ),
)

CANDIDATES_BY_ID: dict[str, TokenizerCandidate] = {c.id: c for c in DEFAULT_CANDIDATES}


def is_strict_loopback_url(url: str) -> bool:
    """Allow only http(s) URLs targeting loopback hosts (127.0.0.0/8, ::1, localhost)."""
    try:
        parsed = urllib.parse.urlparse(url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return False
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def assert_safe_relative_filename(filename: str) -> str:
    """Reject path traversal, drive prefixes, and directory separators in model filenames."""
    cleaned = filename.strip()
    if (
        not cleaned
        or cleaned in (".", "..")
        or "/" in cleaned
        or "\\" in cleaned
        or ":" in cleaned
        or ".." in cleaned
        or any(ord(ch) < 32 for ch in cleaned)
    ):
        raise ValueError(f"Refusing unsafe model filename: {filename!r}")
    return cleaned


def atomic_write_json(path: Path, payload: Any) -> None:
    """Atomically write UTF-8 JSON to disk via temp file + os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + f".{os.getpid()}.{secrets.token_hex(4)}.tmp")
    try:
        with tmp_path.open("w", encoding="utf-8", newline="\n") as f:
            json.dump(payload, f, indent=2, ensure_ascii=False)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def count_words(text: str) -> int:
    return len(WORD_RE.findall(text.strip()))


def count_devanagari_chars(text: str) -> int:
    return len(DEVANAGARI_CHAR_RE.findall(text))


def percentile(values: Sequence[float], p: float) -> float:
    """Compute linear-interpolated percentile in [0, 100]."""
    if not values:
        return 0.0
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    rank = (p / 100.0) * (len(ordered) - 1)
    lo = math.floor(rank)
    hi = math.ceil(rank)
    if lo == hi:
        return float(ordered[lo])
    frac = rank - lo
    return float(ordered[lo] + frac * (ordered[hi] - ordered[lo]))


def load_manifest(manifest_path: Path, limit: int | None = None) -> list[dict[str, Any]]:
    """Load HV2A text intent JSONL rows and validate required utterance fields."""
    if limit is not None and limit <= 0:
        raise ValueError(f"--limit must be a positive integer, got {limit}")
    if not manifest_path.is_file():
        raise FileNotFoundError(f"Text intent manifest not found: {manifest_path}")
    rows: list[dict[str, Any]] = []
    with manifest_path.open("r", encoding="utf-8") as f:
        for line_no, raw in enumerate(f, start=1):
            line = raw.strip()
            if not line:
                continue
            item = json.loads(line)
            if "utterance_hinglish" not in item or "utterance_devanagari_mix" not in item:
                raise ValueError(
                    f"Manifest {manifest_path} line {line_no} missing utterance_hinglish / utterance_devanagari_mix"
                )
            rows.append(item)
            if limit is not None and len(rows) >= limit:
                break
    if not rows:
        raise ValueError(f"Manifest {manifest_path} contains 0 utterances")
    return rows


def summarize_script_counts(
    token_counts: Sequence[int],
    word_counts: Sequence[int],
    char_counts: Sequence[int],
) -> dict[str, Any]:
    total_tokens = sum(token_counts)
    total_words = sum(word_counts)
    total_chars = sum(char_counts)
    per_utt_fertility = [
        (t / w) for t, w in zip(token_counts, word_counts) if w > 0
    ]
    return {
        "utterances": len(token_counts),
        "total_tokens": total_tokens,
        "total_words": total_words,
        "total_chars": total_chars,
        "mean_tokens_per_utterance": round(statistics.mean(token_counts), 3) if token_counts else 0.0,
        "median_tokens_per_utterance": round(statistics.median(token_counts), 3) if token_counts else 0.0,
        "p95_tokens_per_utterance": round(percentile([float(x) for x in token_counts], 95.0), 3),
        "tokens_per_word": round(total_tokens / total_words, 4) if total_words > 0 else 0.0,
        "mean_utterance_tokens_per_word": round(statistics.mean(per_utt_fertility), 4)
        if per_utt_fertility
        else 0.0,
        "tokens_per_char": round(total_tokens / total_chars, 4) if total_chars > 0 else 0.0,
    }


def compute_fertility_metrics(
    rows: Sequence[dict[str, Any]],
    tokenize_fn: Callable[[str], int],
    *,
    model_id: str,
    display_name: str,
    backend_used: str,
    source_ref: str,
    license_badge: str = "",
    vocab_size: int | None = None,
) -> dict[str, Any]:
    """Compute full fertility statistics for one tokenizer on all manifest rows."""
    hi_tokens: list[int] = []
    hi_words: list[int] = []
    hi_chars: list[int] = []

    dev_tokens: list[int] = []
    dev_words: list[int] = []
    dev_chars: list[int] = []

    pure_dev_word_tokens: list[int] = []
    pure_dev_word_count = 0

    ratios: list[float] = []
    per_category: dict[str, dict[str, list[int]]] = {}
    samples: list[dict[str, Any]] = []

    for row in rows:
        utt_id = str(row.get("id", ""))
        category = str(row.get("category", "unknown"))
        hinglish = str(row["utterance_hinglish"]).strip()
        dev_mix = str(row["utterance_devanagari_mix"]).strip()

        t_hi = int(tokenize_fn(hinglish))
        t_dev = int(tokenize_fn(dev_mix))
        w_hi = count_words(hinglish)
        w_dev = count_words(dev_mix)
        c_hi = len(hinglish)
        c_dev = len(dev_mix)

        hi_tokens.append(t_hi)
        hi_words.append(w_hi)
        hi_chars.append(c_hi)
        dev_tokens.append(t_dev)
        dev_words.append(w_dev)
        dev_chars.append(c_dev)

        ratio = (t_dev / t_hi) if t_hi > 0 else 1.0
        ratios.append(ratio)

        # Measure pure Devanagari words inside dev_mix to isolate Devanagari fertility
        dev_only_words = [w for w in WORD_RE.findall(dev_mix) if count_devanagari_chars(w) > 0]
        if dev_only_words:
            dev_only_str = " ".join(dev_only_words)
            pure_dev_word_tokens.append(int(tokenize_fn(dev_only_str)))
            pure_dev_word_count += len(dev_only_words)

        cat_bucket = per_category.setdefault(
            category,
            {
                "hi_tokens": [],
                "hi_words": [],
                "hi_chars": [],
                "dev_tokens": [],
                "dev_words": [],
                "dev_chars": [],
            },
        )
        cat_bucket["hi_tokens"].append(t_hi)
        cat_bucket["hi_words"].append(w_hi)
        cat_bucket["hi_chars"].append(c_hi)
        cat_bucket["dev_tokens"].append(t_dev)
        cat_bucket["dev_words"].append(w_dev)
        cat_bucket["dev_chars"].append(c_dev)

        samples.append(
            {
                "id": utt_id,
                "category": category,
                "utterance_hinglish": hinglish,
                "utterance_devanagari_mix": dev_mix,
                "tokens_hinglish": t_hi,
                "tokens_devanagari_mix": t_dev,
                "inflation_ratio": round(ratio, 4),
            }
        )

    hinglish_summary = summarize_script_counts(hi_tokens, hi_words, hi_chars)
    dev_summary = summarize_script_counts(dev_tokens, dev_words, dev_chars)

    overall_ratio = (
        round(dev_summary["total_tokens"] / hinglish_summary["total_tokens"], 4)
        if hinglish_summary["total_tokens"] > 0
        else 1.0
    )

    by_category_summary: dict[str, Any] = {}
    for cat, b in sorted(per_category.items()):
        c_hi_sum = summarize_script_counts(b["hi_tokens"], b["hi_words"], b["hi_chars"])
        c_dev_sum = summarize_script_counts(b["dev_tokens"], b["dev_words"], b["dev_chars"])
        by_category_summary[cat] = {
            "utterances": c_hi_sum["utterances"],
            "hinglish_tokens_per_word": c_hi_sum["tokens_per_word"],
            "devanagari_mix_tokens_per_word": c_dev_sum["tokens_per_word"],
            "hinglish_mean_tokens": c_hi_sum["mean_tokens_per_utterance"],
            "devanagari_mix_mean_tokens": c_dev_sum["mean_tokens_per_utterance"],
            "devanagari_to_hinglish_ratio": round(
                c_dev_sum["total_tokens"] / c_hi_sum["total_tokens"], 4
            )
            if c_hi_sum["total_tokens"] > 0
            else 1.0,
        }

    top_inflation = sorted(samples, key=lambda s: (-s["inflation_ratio"], s["id"]))[:5]

    return {
        "model_id": model_id,
        "display_name": display_name,
        "backend": backend_used,
        "source_ref": source_ref,
        "license_badge": license_badge,
        "vocab_size": vocab_size,
        "hinglish": hinglish_summary,
        "devanagari_mix": dev_summary,
        "devanagari_only_words": {
            "total_words": pure_dev_word_count,
            "total_tokens": sum(pure_dev_word_tokens),
            "tokens_per_word": round(sum(pure_dev_word_tokens) / pure_dev_word_count, 4)
            if pure_dev_word_count > 0
            else 0.0,
        },
        "devanagari_to_hinglish_ratio": overall_ratio,
        "mean_per_utterance_inflation_ratio": round(statistics.mean(ratios), 4) if ratios else 1.0,
        "p95_per_utterance_inflation_ratio": round(percentile(ratios, 95.0), 4) if ratios else 1.0,
        "by_category": by_category_summary,
        "top_inflation_examples": top_inflation,
    }


def _find_free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _http_json(
    url: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    api_key: str | None = None,
    timeout: float = 10.0,
) -> dict[str, Any]:
    if not is_strict_loopback_url(url):
        raise ValueError(f"Refusing non-loopback HTTP request to {url!r}")
    headers = {"Accept": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    data: bytes | None = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
    return json.loads(raw)


class LlamaServerTokenizerSession:
    """Context manager launching a loopback llama-server to query exact GGUF `/tokenize`."""

    def __init__(
        self,
        binary_path: Path,
        gguf_path: Path,
        *,
        startup_timeout_s: float = 60.0,
    ) -> None:
        self.binary_path = binary_path
        self.gguf_path = gguf_path
        self.startup_timeout_s = startup_timeout_s
        self.port = _find_free_loopback_port()
        self.api_key = f"karta-tok-{secrets.token_hex(16)}"
        self.base_url = f"http://127.0.0.1:{self.port}"
        self._proc: subprocess.Popen[bytes] | None = None
        self.vocab_size: int | None = None

    def __enter__(self) -> "LlamaServerTokenizerSession":
        if not self.binary_path.is_file():
            raise FileNotFoundError(f"llama-server binary not found: {self.binary_path}")
        if not self.gguf_path.is_file():
            raise FileNotFoundError(f"GGUF file not found: {self.gguf_path}")

        env = os.environ.copy()
        env["LLAMA_ARG_API_KEY"] = self.api_key
        cmd = [
            str(self.binary_path),
            "--model",
            str(self.gguf_path),
            "--host",
            "127.0.0.1",
            "--port",
            str(self.port),
            "--ctx-size",
            "512",
            "--no-warmup",
        ]
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self._proc = subprocess.Popen(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            env=env,
            shell=False,
            creationflags=creationflags,
        )
        self._wait_ready()
        self._fetch_vocab_size()
        return self

    def _wait_ready(self) -> None:
        deadline = time.monotonic() + self.startup_timeout_s
        health_url = f"{self.base_url}/health"
        while time.monotonic() < deadline:
            if self._proc and self._proc.poll() is not None:
                stderr = ""
                if self._proc.stderr:
                    stderr = self._proc.stderr.read().decode("utf-8", errors="replace")[-1200:]
                raise RuntimeError(
                    f"llama-server exited early (code {self._proc.returncode}) for {self.gguf_path.name}: {stderr}"
                )
            try:
                data = _http_json(health_url, api_key=self.api_key, timeout=2.0)
                if data.get("status") == "ok":
                    return
            except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError):
                pass
            time.sleep(0.25)
        raise TimeoutError(
            f"Timed out waiting for llama-server on {health_url} after {self.startup_timeout_s}s"
        )

    def _fetch_vocab_size(self) -> None:
        try:
            models = _http_json(f"{self.base_url}/v1/models", api_key=self.api_key, timeout=5.0)
            items = models.get("data") or []
            if items and isinstance(items[0], dict):
                meta = items[0].get("meta") or {}
                if isinstance(meta, dict) and isinstance(meta.get("n_vocab"), int):
                    self.vocab_size = int(meta["n_vocab"])
        except Exception:
            self.vocab_size = None

    def count_tokens(self, text: str) -> int:
        res = _http_json(
            f"{self.base_url}/tokenize",
            method="POST",
            payload={"content": text, "add_special": False, "parse_special": False},
            api_key=self.api_key,
            timeout=15.0,
        )
        tokens = res.get("tokens")
        if not isinstance(tokens, list):
            raise RuntimeError(f"Unexpected /tokenize response: {res!r}")
        return len(tokens)

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._proc is not None:
            try:
                if self._proc.poll() is None:
                    self._proc.terminate()
                    try:
                        self._proc.wait(timeout=5.0)
                    except subprocess.TimeoutExpired:
                        self._proc.kill()
                        self._proc.wait(timeout=5.0)
            finally:
                if self._proc.stderr:
                    self._proc.stderr.close()
                self._proc = None


def load_hf_tokenizer(repo_id: str) -> tuple[Callable[[str], int], int | None, str]:
    """Load an ungated Hugging Face tokenizer.json via huggingface_hub + tokenizers."""
    from huggingface_hub import hf_hub_download  # type: ignore[import-not-found]
    from tokenizers import Tokenizer  # type: ignore[import-not-found]

    tok_path = hf_hub_download(repo_id=repo_id, filename="tokenizer.json")
    tokenizer = Tokenizer.from_file(tok_path)
    vocab_size = tokenizer.get_vocab_size()

    def _count(text: str) -> int:
        return len(tokenizer.encode(text, add_special_tokens=False).ids)

    return _count, int(vocab_size), f"hf:{repo_id}/tokenizer.json"


def find_llama_server_binary(bin_dir: Path) -> Path | None:
    exe_name = "llama-server.exe" if os.name == "nt" else "llama-server"
    candidate = bin_dir / exe_name
    return candidate if candidate.is_file() else None


def resolve_candidates(model_ids: Sequence[str] | None) -> list[TokenizerCandidate]:
    if not model_ids:
        return list(DEFAULT_CANDIDATES)
    selected: list[TokenizerCandidate] = []
    for raw in model_ids:
        key = raw.strip()
        if not key:
            continue
        if key not in CANDIDATES_BY_ID:
            valid = ", ".join(CANDIDATES_BY_ID.keys())
            raise ValueError(f"Unknown model id {key!r}. Valid options: {valid}")
        selected.append(CANDIDATES_BY_ID[key])
    return selected


def _build_dry_run_plan(
    candidates: Sequence[TokenizerCandidate],
    models_dir: Path,
    llama_bin: Path | None,
    backend: str,
) -> list[dict[str, Any]]:
    plan: list[dict[str, Any]] = []
    for cand in candidates:
        safe_gguf = assert_safe_relative_filename(cand.gguf_filename)
        gguf_path = models_dir / safe_gguf
        planned_backend = (
            ("llama-server" if (llama_bin and gguf_path.is_file()) else "hf")
            if backend == "auto"
            else backend
        )
        plan.append(
            {
                "model_id": cand.id,
                "display_name": cand.display_name,
                "planned_backend": planned_backend,
                "gguf_path": str(gguf_path),
                "gguf_present": gguf_path.is_file(),
                "llama_server_present": bool(llama_bin),
                "hf_tokenizer_repo": cand.hf_tokenizer_repo,
                "license_badge": cand.license_badge,
            }
        )
    return plan


def _evaluate_candidate(
    cand: TokenizerCandidate,
    rows: Sequence[dict[str, Any]],
    models_dir: Path,
    bin_dir: Path,
    llama_bin: Path | None,
    backend: str,
) -> dict[str, Any]:
    safe_gguf = assert_safe_relative_filename(cand.gguf_filename)
    gguf_path = (models_dir / safe_gguf).resolve()
    if not gguf_path.is_relative_to(models_dir.resolve()):
        raise ValueError(f"GGUF path escaped models_dir: {gguf_path}")

    chosen_backend = (
        ("llama-server" if (llama_bin and gguf_path.is_file()) else "hf")
        if backend == "auto"
        else backend
    )
    if chosen_backend == "llama-server":
        if not llama_bin:
            raise FileNotFoundError(
                f"--backend llama-server requested, but llama-server was not found in {bin_dir}"
            )
        with LlamaServerTokenizerSession(llama_bin, gguf_path) as session:
            return compute_fertility_metrics(
                rows,
                session.count_tokens,
                model_id=cand.id,
                display_name=cand.display_name,
                backend_used="llama-server:/tokenize",
                source_ref=gguf_path.name,
                license_badge=cand.license_badge,
                vocab_size=session.vocab_size,
            )
    if chosen_backend == "hf":
        tok_fn, vocab_size, source_ref = load_hf_tokenizer(cand.hf_tokenizer_repo)
        return compute_fertility_metrics(
            rows,
            tok_fn,
            model_id=cand.id,
            display_name=cand.display_name,
            backend_used="hf:tokenizers",
            source_ref=source_ref,
            license_badge=cand.license_badge,
            vocab_size=vocab_size,
        )
    raise ValueError(f"Unsupported backend: {chosen_backend!r}")


def run_benchmark(
    *,
    manifest_path: Path,
    models_dir: Path,
    bin_dir: Path,
    model_ids: Sequence[str] | None = None,
    backend: str = "auto",
    limit: int | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    rows = load_manifest(manifest_path, limit=limit)
    candidates = resolve_candidates(model_ids)
    llama_bin = find_llama_server_binary(bin_dir)

    hi_word_counts = [count_words(str(r["utterance_hinglish"])) for r in rows]
    dev_word_counts = [count_words(str(r["utterance_devanagari_mix"])) for r in rows]
    dev_char_counts = [count_devanagari_chars(str(r["utterance_devanagari_mix"])) for r in rows]

    dataset_summary = {
        "manifest_path": str(manifest_path),
        "utterance_count": len(rows),
        "hinglish_total_words": sum(hi_word_counts),
        "devanagari_mix_total_words": sum(dev_word_counts),
        "devanagari_script_chars": sum(dev_char_counts),
        "categories": sorted({str(r.get("category", "unknown")) for r in rows}),
    }

    if dry_run:
        return {
            "schema_version": "hv2a.tokenizer_fertility.v1",
            "dry_run": True,
            "generated_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "dataset": dataset_summary,
            "plan": _build_dry_run_plan(candidates, models_dir, llama_bin, backend),
            "results": [],
        }

    results = [
        _evaluate_candidate(cand, rows, models_dir, bin_dir, llama_bin, backend)
        for cand in candidates
    ]

    return {
        "schema_version": "hv2a.tokenizer_fertility.v1",
        "dry_run": False,
        "generated_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "dataset": dataset_summary,
        "results": results,
    }


def format_markdown_table(report: dict[str, Any]) -> str:
    lines = [
        "| Model | Backend | Vocab | Hinglish tok/utt | Hinglish tok/word | Devanagari-mix tok/utt | Devanagari-mix tok/word | Pure-Devanagari tok/word | Dev/Rom Inflation |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for r in report.get("results", []):
        vocab = str(r["vocab_size"]) if r.get("vocab_size") else "n/a"
        hi = r["hinglish"]
        dev = r["devanagari_mix"]
        pure = r["devanagari_only_words"]
        lines.append(
            f"| {r['display_name']} | `{r['backend']}` | {vocab} | "
            f"{hi['mean_tokens_per_utterance']:.2f} | {hi['tokens_per_word']:.3f} | "
            f"{dev['mean_tokens_per_utterance']:.2f} | {dev['tokens_per_word']:.3f} | "
            f"{pure['tokens_per_word']:.3f} | **{r['devanagari_to_hinglish_ratio']:.3f}x** |"
        )
    return "\n".join(lines)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Measure Hinglish vs. Devanagari-mix tokenizer fertility across Karta Week 2 LLM candidates."
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        default=DEFAULT_MANIFEST,
        help="Path to hv2a_text_intents_v0.jsonl",
    )
    parser.add_argument(
        "--models-dir",
        type=Path,
        default=DEFAULT_MODELS_DIR,
        help="Directory containing candidate GGUF files (gitignored).",
    )
    parser.add_argument(
        "--bin-dir",
        type=Path,
        default=DEFAULT_BIN_DIR,
        help="Directory containing llama-server binary (gitignored).",
    )
    parser.add_argument(
        "--models",
        type=str,
        default="",
        help="Comma-separated candidate IDs (lfm3-1.7b,llama-3.2-3b,gemma-4-e2b). Default: all.",
    )
    parser.add_argument(
        "--backend",
        choices=("auto", "llama-server", "hf"),
        default="auto",
        help="Tokenization backend. 'auto' prefers exact GGUF llama-server /tokenize when present.",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Optional max number of utterances to evaluate.",
    )
    parser.add_argument(
        "--out-json",
        type=Path,
        default=DEFAULT_OUT_JSON,
        help="Path to write JSON results atomically.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate manifest and print execution plan without network or subprocess calls.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)
    model_ids = [m.strip() for m in args.models.split(",") if m.strip()] if args.models else None
    report = run_benchmark(
        manifest_path=args.manifest,
        models_dir=args.models_dir,
        bin_dir=args.bin_dir,
        model_ids=model_ids,
        backend=args.backend,
        limit=args.limit,
        dry_run=args.dry_run,
    )
    if args.dry_run:
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0

    if args.out_json:
        atomic_write_json(args.out_json, report)
        print(f"Wrote tokenizer fertility results to {args.out_json}")
    print(format_markdown_table(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
