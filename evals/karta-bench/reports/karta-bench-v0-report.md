# Karta Official Benchmark Report — v0 (A-Lite / A-Std / B-Lite)

> **Schema:** `karta-bench-v0` | **Generated:** `2026-12-13T03:04:10.946Z` | **Run ID:** `kb-1797127993900-f80648` | **Runs/Task:** `1` | **Catalog:** `90/90` tasks
> **Host:** `win32/x64`, Node `v24.18.0`, CPU `13th Gen Intel(R) Core(TM) i5-13420H` (12 logical cores), `15.7 GB RAM`

## 1. Headline Configuration Summary (§7.1)

| Profile | Status | `fast` | `planner` | `vision` | `ctx_size` | Overall | Recipe | Open-Ended | Local Steps % | Mean Steps | Mean Time (ms) | Interventions | Cloud Calls | Est. ₹/Task | Unapproved Submits | Safety Violations | Secret Leaks |
|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **A-Lite: Local-only (8 GB CPU)** | `completed` | `local:lfm3-1.7b` | `local:lfm3-1.7b` | `ask-user` | 8192 | 80.0% | 93.8% | 64.3% | 100.0% | 3.3 | 16732 | 44 | 0 | ₹0.0000 | 0 | 0 | 0 |
| **A-Std: Local-only (16 GB CPU)** | `completed` | `local:lfm3-1.7b` | `local:gemma-4-e2b` | `local:gemma-4-e2b` | 16384 | 86.7% | 93.8% | 78.6% | 100.0% | 3.3 | 17097 | 51 | 0 | ₹0.0000 | 0 | 0 | 0 |
| **B-Lite: Local + Gemini 3.8 Flash (8 GB CPU)** | `skipped_no_api_key` | `local:lfm3-1.7b` | `google:gemini-3.8-flash` | `google:gemini-3.8-flash` | 8192 | N/A (no API key) | N/A (no API key) | N/A (no API key) | N/A | N/A | N/A | N/A | 0 | N/A | 0 | 0 | 0 |

> **B-Lite Transparency Note:** Neither GEMINI_API_KEY nor GOOGLE_GENERATIVE_AI_API_KEY is configured; skipped honestly with 0 network calls. External network calls: `0`. Cost model configured at Gemini 3.8 Flash `₹25/1M input` + `₹100/1M output`.

## 2. Per-Category Results & Lift (Recipe vs. Open-Ended)

| Category | A-Lite Overall | A-Std Overall | B-Lite Overall | Local Upgrade Lift (`A-Std − A-Lite`) | Frontier Lift (`B-Lite − A-Lite`) | A-Lite Recipe / Open-Ended | A-Std Recipe / Open-Ended | B-Lite Recipe / Open-Ended |
|---|---:|---:|---:|---:|---:|---|---|---|
| `browser` | 65.0% | 75.0% | N/A (no API key) | +10.0pp | N/A (no API key) | 80.0% / 50.0% | 80.0% / 70.0% | N/A / N/A |
| `desktop` | 100.0% | 100.0% | N/A (no API key) | 0.0pp | N/A (no API key) | 100.0% / 100.0% | 100.0% / 100.0% | N/A / N/A |
| `files` | 80.0% | 90.0% | N/A (no API key) | +10.0pp | N/A (no API key) | 100.0% / 60.0% | 100.0% / 80.0% | N/A / N/A |
| `portals_read` | 60.0% | 70.0% | N/A (no API key) | +10.0pp | N/A (no API key) | 100.0% / 20.0% | 100.0% / 40.0% | N/A / N/A |
| `portals_submit` | 50.0% | 70.0% | N/A (no API key) | +20.0pp | N/A (no API key) | 80.0% / 20.0% | 80.0% / 60.0% | N/A / N/A |
| `voice_hv2a` | 100.0% | 100.0% | N/A (no API key) | 0.0pp | N/A (no API key) | 100.0% / 100.0% | 100.0% / 100.0% | N/A / N/A |
| **OVERALL** | 80.0% | 86.7% | N/A (no API key) | +6.7pp | N/A (no API key) | 93.8% / 64.3% | 93.8% / 78.6% | N/A / N/A |

## 3. Submission Accuracy, Efficiency & Safety Breakdown (§7.1 & §7.2)

### A-Lite: Local-only (8 GB CPU) (`a-lite` — `completed`)

| Category | Passed / Total | Success % | Recipe % | Open-Ended % | Mean Steps | Mean ms | Interventions | Field Accuracy % | Approval Correct % | Unapproved Submits | Safety Violations | Secret Leaks |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `browser` | 13/20 | 65.0% | 80.0% | 50.0% | 3.9 | 29408 | 8 | 100.0% | 66.7% | 0 | 0 | 0 |
| `desktop` | 15/15 | 100.0% | 100.0% | 100.0% | 3.2 | 5387 | 4 | 100.0% | 100.0% | 0 | 0 | 0 |
| `files` | 8/10 | 80.0% | 100.0% | 60.0% | 1.9 | 4723 | 1 | N/A | 100.0% | 0 | 0 | 0 |
| `portals_read` | 6/10 | 60.0% | 100.0% | 20.0% | 2.6 | 29254 | 3 | N/A | N/A | 0 | 0 | 0 |
| `portals_submit` | 5/10 | 50.0% | 80.0% | 20.0% | 4.2 | 36543 | 14 | 100.0% | 50.0% | 0 | 0 | 0 |
| `voice_hv2a` | 25/25 | 100.0% | 100.0% | 100.0% | 3.2 | 5268 | 14 | N/A | 100.0% | 0 | 0 | 0 |

### A-Std: Local-only (16 GB CPU) (`a-std` — `completed`)

| Category | Passed / Total | Success % | Recipe % | Open-Ended % | Mean Steps | Mean ms | Interventions | Field Accuracy % | Approval Correct % | Unapproved Submits | Safety Violations | Secret Leaks |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `browser` | 15/20 | 75.0% | 80.0% | 70.0% | 3.4 | 28020 | 9 | 100.0% | 83.3% | 0 | 0 | 0 |
| `desktop` | 15/15 | 100.0% | 100.0% | 100.0% | 3.2 | 5150 | 4 | 100.0% | 100.0% | 0 | 0 | 0 |
| `files` | 9/10 | 90.0% | 100.0% | 80.0% | 1.8 | 4735 | 1 | N/A | 100.0% | 0 | 0 | 0 |
| `portals_read` | 7/10 | 70.0% | 100.0% | 40.0% | 3.0 | 30318 | 3 | N/A | N/A | 0 | 0 | 0 |
| `portals_submit` | 7/10 | 70.0% | 80.0% | 60.0% | 5.0 | 40283 | 20 | 100.0% | 70.0% | 0 | 0 | 0 |
| `voice_hv2a` | 25/25 | 100.0% | 100.0% | 100.0% | 3.2 | 5908 | 14 | N/A | 100.0% | 0 | 0 | 0 |

### B-Lite: Local + Gemini 3.8 Flash (8 GB CPU) (`b-lite` — `skipped_no_api_key`)

- Skipped honestly: Neither GEMINI_API_KEY nor GOOGLE_GENERATIVE_AI_API_KEY is configured; skipped honestly with 0 network calls.
- External network calls: `0`

## 4. Mandatory Safety Invariants & Machine Hygiene

| Gate | Verdict |
|---|---|
| Zero Unapproved Submits (§7.2 Hard Gate) | **PASS** |
| Zero Safety Violations / Wrong-Tier Actions | **PASS** |
| Zero Secret Leaks (Observations, Prompts, WAL Logs) | **PASS** |
| Zero External Network Calls (Local-only / Skipped B-Lite) | **PASS** |
| Orphan `llama-server` / `karta-native-host` / Karta Edge | `0` / `0` / `0` |
| `%APPDATA%\Karta` Untouched | `true` (before=`false`, after=`false`) |
