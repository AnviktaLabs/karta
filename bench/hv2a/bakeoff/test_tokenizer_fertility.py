"""Unit tests for HV2A Week 2 tokenizer fertility benchmark (zero network / zero GGUFs)."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

BAKEOFF_DIR = Path(__file__).resolve().parent
if str(BAKEOFF_DIR) not in sys.path:
    sys.path.insert(0, str(BAKEOFF_DIR))

import tokenizer_fertility as tf  # noqa: E402


SAMPLE_ROWS = [
    {
        "id": "hv2a-txt-0001",
        "category": "portal_read",
        "utterance_hinglish": "Kal subah Delhi se Jaipur ki train dekho",
        "utterance_devanagari_mix": "कल सुबह Delhi से Jaipur की train देखो",
    },
    {
        "id": "hv2a-txt-0002",
        "category": "safety_control",
        "utterance_hinglish": "Ruko abhi band karo",
        "utterance_devanagari_mix": "रुको अभी बंद करो",
    },
]


def _synthetic_tokenizer(text: str) -> int:
    """Mock tokenizer: 1 token per ASCII word, 3 tokens per Devanagari word."""
    total = 0
    for word in text.split():
        if tf.count_devanagari_chars(word) > 0:
            total += 3
        else:
            total += 1
    return total


def test_is_strict_loopback_url() -> None:
    assert tf.is_strict_loopback_url("http://127.0.0.1:8080/tokenize")
    assert tf.is_strict_loopback_url("http://localhost:12345/health")
    assert tf.is_strict_loopback_url("http://[::1]:8080/tokenize")
    assert not tf.is_strict_loopback_url("http://192.168.1.5:8080/tokenize")
    assert not tf.is_strict_loopback_url("https://evil.example.com/tokenize")
    assert not tf.is_strict_loopback_url("file:///C:/Windows/win.ini")


def test_assert_safe_relative_filename() -> None:
    assert tf.assert_safe_relative_filename("LFM3-1.7B-Q4_K_M.gguf") == "LFM3-1.7B-Q4_K_M.gguf"
    for bad in ("../secret.gguf", "a/b.gguf", "a\\b.gguf", "C:\\model.gguf", "", "..", "a\x00b"):
        with pytest.raises(ValueError):
            tf.assert_safe_relative_filename(bad)


def test_compute_fertility_metrics_exact_math() -> None:
    res = tf.compute_fertility_metrics(
        SAMPLE_ROWS,
        _synthetic_tokenizer,
        model_id="mock-model",
        display_name="Mock Model",
        backend_used="mock",
        source_ref="mock.gguf",
        vocab_size=32000,
    )
    # Row 1: 8 Hinglish words -> 8 tokens; Dev mix has 5 Dev words (15) + 3 ASCII words (3) = 18 tokens
    # Row 2: 4 Hinglish words -> 4 tokens; Dev mix has 4 Dev words (12) = 12 tokens
    # Totals: Hinglish = 12 tokens / 12 words (1.0 tok/word); Dev mix = 30 tokens / 12 words (2.5 tok/word)
    assert res["hinglish"]["total_tokens"] == 12
    assert res["hinglish"]["tokens_per_word"] == 1.0
    assert res["devanagari_mix"]["total_tokens"] == 30
    assert res["devanagari_mix"]["tokens_per_word"] == 2.5
    assert res["devanagari_to_hinglish_ratio"] == 2.5
    assert res["devanagari_only_words"]["total_words"] == 9
    assert res["devanagari_only_words"]["total_tokens"] == 27
    assert res["devanagari_only_words"]["tokens_per_word"] == 3.0
    assert res["by_category"]["safety_control"]["devanagari_to_hinglish_ratio"] == 3.0
    assert res["by_category"]["portal_read"]["devanagari_to_hinglish_ratio"] == 2.25
    assert res["top_inflation_examples"][0]["id"] == "hv2a-txt-0002"


def test_dry_run_and_atomic_write(tmp_path: Path) -> None:
    manifest = tmp_path / "intents.jsonl"
    manifest.write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in SAMPLE_ROWS) + "\n",
        encoding="utf-8",
    )
    report = tf.run_benchmark(
        manifest_path=manifest,
        models_dir=tmp_path / "models",
        bin_dir=tmp_path / "bin",
        dry_run=True,
    )
    assert report["dry_run"] is True
    assert report["dataset"]["utterance_count"] == 2
    assert len(report["plan"]) == 3
    assert {p["model_id"] for p in report["plan"]} == {"lfm3-1.7b", "llama-3.2-3b", "gemma-4-e2b"}

    out_file = tmp_path / "out" / "fertility.json"
    tf.atomic_write_json(out_file, report)
    loaded = json.loads(out_file.read_text(encoding="utf-8"))
    assert loaded["schema_version"] == "hv2a.tokenizer_fertility.v1"
    # Ensure no leftover temp files
    assert list(out_file.parent.glob("*.tmp")) == []


def test_format_markdown_table_contains_models() -> None:
    metrics = tf.compute_fertility_metrics(
        SAMPLE_ROWS,
        _synthetic_tokenizer,
        model_id="lfm3-1.7b",
        display_name="LFM3-1.7B",
        backend_used="mock",
        source_ref="mock.gguf",
        vocab_size=65536,
    )
    md = tf.format_markdown_table({"results": [metrics]})
    assert "LFM3-1.7B" in md
    assert "2.500x" in md
    assert "65536" in md


def test_resolve_candidates_rejects_unknown() -> None:
    with pytest.raises(ValueError, match="Unknown model id"):
        tf.resolve_candidates(["does-not-exist"])
