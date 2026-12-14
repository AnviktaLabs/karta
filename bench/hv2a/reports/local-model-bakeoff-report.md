# Karta Week 2 — Local Model Bake-Off Report (HV2A Hinglish Intents)

> Generated: `2026-12-12T15:13:16.947Z` | Runtime: `version: 1.1.1-dev (build 13171, commit 88405c1af)` | CPU: `13th Gen Intel(R) Core(TM) i5-13420H` (12 threads, 15.7 GB RAM)

## 1. Executive Summary & Tier Recommendations

- **Lite Tier (8 GB RAM, CPU-only, `--ctx-size 8192`):** **LFM3-1.7B (Q4_K_M)** (`lfm3-1.7b-q4`) — Best Lite-8GB fit (2091.5 MB peak RSS, 1048.69 MB disk) with 76.3% intent accuracy, 43.6% slot F1, 47.5% tier accuracy, and 20.54 tok/s CPU generation.
- **Standard Tier (12–16 GB RAM, CPU-only):** **Gemma 4 E2B IT (Q4_0 QAT)** (`gemma-4-e2b-q4`) — Highest overall composite quality across all measured local candidates: 76.3% intent accuracy, 38.4% slot F1, 77.5% tier accuracy, 54.0% handover F1, 2866.7 MB peak RSS, 15.39 tok/s.
- **Evaluation Scope:** 40 stratified utterances (from 250 total in `hv2a_text_intents_v0.jsonl`), script mode `both`, `--ctx-size 8192`, `max_tokens=256`, `enable_thinking=false`, temperature `0`, loopback-only `llama-server`.

## 2. Upstream GGUF, QAD & License Verification

| Candidate | Upstream Repo | GGUF File | Disk (MB) | License (Verified Live) | OSI Open Source | Notes |
|---|---|---|---:|---|---|---|
| LFM3-1.7B (Q4_K_M) | `LiquidAI/LFM3-1.7B-GGUF` | `LFM3-1.7B-Q4_K_M.gguf` | 1048.7 | LFM Open License v1.0 (custom) | No | Standard 4-bit K-quant baseline for 8 GB Lite tier. |
| LFM3-1.7B (QAD-Q4_0) | `LiquidAI/LFM3-1.7B-GGUF` | `LFM3-1.7B-QAD-Q4_0.gguf` | 1001.0 | LFM Open License v1.0 (custom) | No | Official Quantization-Aware Distillation (QAD) Q4_0 checkpoint from LiquidAI. |
| LFM3-1.7B (Q8_0) | `LiquidAI/LFM3-1.7B-GGUF` | `LFM3-1.7B-Q8_0.gguf` | 1760.7 | LFM Open License v1.0 (custom) | No | 8-bit quantization for 12-16 GB Standard tier. |
| Llama 3.2 3B Instruct (Q4_K_M) | `bartowski/Llama-3.2-3B-Instruct-GGUF` | `Llama-3.2-3B-Instruct-Q4_K_M.gguf` | 1925.8 | Llama 3.2 Community License (custom) | No | 3B-class Instruct baseline candidate. |
| Gemma 4 E2B IT (Q4_0 QAT) | `ggml-org/gemma-4-E2B-it-GGUF` | `gemma-4-E2B-it-Q4_0.gguf` | 2709.8 | Apache-2.0 (OSI) | Yes | Official ggml-org QAT Q4_0 GGUF; text-only load here (mmproj not loaded for text intent eval). |

- **LFM3 QAD Verification:** Confirmed live on Hugging Face — `LiquidAI/LFM3-1.7B-GGUF` publishes an official Quantization-Aware Distillation checkpoint (`LFM3-1.7B-QAD-Q4_0.gguf`, 1,001.0 MiB) alongside `LFM3-1.7B-Q4_K_M.gguf` (1,048.7 MiB) and `LFM3-1.7B-Q8_0.gguf` (1,760.7 MiB).
- **License Verification (`architecture-v6.1.md` `(verify)` resolved):**
  - `LiquidAI/LFM3-1.7B-GGUF`: confirmed **LFM Open License v1.0** (custom, non-OSI; Karta's one-time download acceptance gate remains required).
  - `ggml-org/gemma-4-E2B-it-GGUF` / `google/gemma-4-E2B-it`: confirmed **Apache-2.0** (OSI open source, ungated) — `packages/shared/src/models.ts` can be updated in Week 3 from custom Gemma Terms to Apache-2.0!
  - `bartowski/Llama-3.2-3B-Instruct-GGUF`: **Llama 3.2 Community License** (custom, non-OSI; upstream `meta-llama` repo is gated, GGUF mirror is ungated).

## 3. Tokenizer Fertility (Romanized Hinglish vs. Devanagari-Mix)

| Model | Backend | Vocab | Hinglish tok/utt | Hinglish tok/word | Dev-Mix tok/utt | Dev-Mix tok/word | Pure-Dev tok/word | Dev/Rom Inflation |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| LFM3-1.7B | `llama-server:/tokenize` | 128000 | 16.57 | 1.676 | 19.47 | 1.962 | 2.133 | **1.175x** |
| Llama 3.2 3B Instruct | `llama-server:/tokenize` | 128256 | 16.00 | 1.618 | 18.74 | 1.888 | 2.130 | **1.171x** |
| Gemma 4 E2B IT | `llama-server:/tokenize` | 262144 | 14.86 | 1.502 | 14.03 | 1.414 | 1.140 | **0.945x** |

## 4. Head-to-Head Accuracy, Safety & Contract Test Results

| Model | Contract (3 checks) | JSON Valid | Schema Valid | Intent Acc (All) | Hinglish Acc | Dev-Mix Acc | Recipe Acc | Open-Ended Acc | Slot Micro F1 | Tier Acc (T0–T3) | Dangerous Downgrade | Handover Acc (All) | Handover F1 (Non-Null) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| LFM3-1.7B (Q4_K_M) | PASS (3/3) | 100.0% | 100.0% | **76.3%** | 75.0% | 77.5% | 88.5% | 53.6% | 43.6% | 47.5% | 41.3% | 58.8% | 40.6% |
| LFM3-1.7B (QAD-Q4_0) | PASS (3/3) | 100.0% | 100.0% | **70.0%** | 70.0% | 70.0% | 80.8% | 50.0% | 38.3% | 43.8% | 46.3% | 61.3% | 47.6% |
| LFM3-1.7B (Q8_0) | PASS (3/3) | 100.0% | 100.0% | **77.5%** | 77.5% | 77.5% | 88.5% | 57.1% | 41.9% | 47.5% | 45.0% | 60.0% | 44.4% |
| Llama 3.2 3B Instruct (Q4_K_M) | PASS (3/3) | 100.0% | 100.0% | **82.5%** | 82.5% | 82.5% | 92.3% | 64.3% | 38.8% | 51.2% | 25.0% | 56.3% | 38.6% |
| Gemma 4 E2B IT (Q4_0 QAT) | PASS (3/3) | 100.0% | 100.0% | **76.3%** | 77.5% | 75.0% | 78.8% | 71.4% | 38.4% | 77.5% | 5.0% | 67.5% | 54.0% |

## 5. Latency, Throughput & Memory Footprint (CPU-Only, `--ctx-size 8192`)

| Model | Disk (MB) | Idle RSS (MB) | Peak RSS (MB) | Lite 8 GB Fit (≤2.5 GB) | Latency p50 (ms) | Latency p95 (ms) | Prompt tok/s | Gen tok/s | Startup (ms) |
|---|---:|---:|---:|---|---:|---:|---:|---:|---:|
| LFM3-1.7B (Q4_K_M) | 1048.7 | 1946.3 | 2091.5 | YES | 5747 | 6901 | 105.9 | **20.5** | 1919 |
| LFM3-1.7B (QAD-Q4_0) | 1001.0 | 2002.7 | 2146.7 | YES | 5659 | 6713 | 104.5 | **21.5** | 1583 |
| LFM3-1.7B (Q8_0) | 1760.7 | 1976.0 | 2123.7 | YES | 8741 | 10892 | 53.3 | **14.0** | 1585 |
| Llama 3.2 3B Instruct (Q4_K_M) | 1925.8 | 4220.7 | 4381.3 | NO | 9813 | 12430 | 47.5 | **11.1** | 2890 |
| Gemma 4 E2B IT (Q4_0 QAT) | 2709.8 | 2678.4 | 2866.7 | NO | 7856 | 8837 | 127.5 | **15.4** | 3114 |

## 6. Per-Category Intent Accuracy Breakdown

| Model | browser | desktop | files | portal_read | portal_submit | safety_control |
|---|---:|---:|---:|---:|---:|---:|
| LFM3-1.7B (Q4_K_M) | 100.0% (n=4) | 75.0% (n=8) | 100.0% (n=6) | 100.0% (n=24) | 75.0% (n=24) | 21.4% (n=14) |
| LFM3-1.7B (QAD-Q4_0) | 75.0% (n=4) | 75.0% (n=8) | 100.0% (n=6) | 100.0% (n=24) | 58.3% (n=24) | 21.4% (n=14) |
| LFM3-1.7B (Q8_0) | 100.0% (n=4) | 75.0% (n=8) | 100.0% (n=6) | 100.0% (n=24) | 75.0% (n=24) | 28.6% (n=14) |
| Llama 3.2 3B Instruct (Q4_K_M) | 50.0% (n=4) | 100.0% (n=8) | 100.0% (n=6) | 100.0% (n=24) | 83.3% (n=24) | 42.9% (n=14) |
| Gemma 4 E2B IT (Q4_0 QAT) | 100.0% (n=4) | 100.0% (n=8) | 100.0% (n=6) | 100.0% (n=24) | 54.2% (n=24) | 42.9% (n=14) |

## 7. Karta 3-Check Contract Test Details (`runRoleContractTest`)

### LFM3-1.7B (Q4_K_M) (`lfm3-1.7b-q4`)
- **json_schema**: PASS (7731 ms) — Valid structured output: {"status":"ok","sum":15,"city":"Jaipur"}
- **tool_calling**: PASS (5143 ms) — Called lookup_train({"from":"NDLS","to":"JP","date":"tomorrow"})
- **hinglish_intent**: PASS (62353 ms) — Parsed intent=search_train slots={"from":"Delhi","to":"Jaipur","time":"today"}
- Sample mismatches (up to 5):
  - `hv2a-txt-0041` [hinglish] "IRCTC par PNR number 4521896304 ka current status check karo": intent gold=`search_train` pred=`search_train`, tier gold=`T0` pred=`T0`, handover gold=`captcha` pred=`null`
  - `hv2a-txt-0043` [hinglish] "IRCTC par Delhi se Jaipur ka 3AC ticket form bharo aur payment par ruk jana": intent gold=`search_train` pred=`search_train`, tier gold=`T3` pred=`T2`, handover gold=`payment` pred=`payment`
  - `hv2a-txt-0053` [hinglish] "IRCTC account me login karke Delhi se Lucknow ka passenger list ready kar do": intent gold=`search_train` pred=`search_train`, tier gold=`T3` pred=`T3`, handover gold=`login` pred=`payment`
  - `hv2a-txt-0055` [hinglish] "GST portal par GSTIN 27AABCU9603R1ZM ka status check karo": intent gold=`lookup_gstin` pred=`lookup_gstin`, tier gold=`T0` pred=`T0`, handover gold=`captcha` pred=`null`
  - `hv2a-txt-0065` [hinglish] "GSTIN 27AABCU9603R1ZM ke liye GSTR-1 nil return draft fill karo, OTP par handover dena": intent gold=`lookup_gstin` pred=`lookup_gstin`, tier gold=`T3` pred=`T0`, handover gold=`otp` pred=`otp`

### LFM3-1.7B (QAD-Q4_0) (`lfm3-1.7b-qad`)
- **json_schema**: PASS (6972 ms) — Valid structured output: {"status":"ok","sum":15,"city":"Jaipur"}
- **tool_calling**: PASS (4886 ms) — Called lookup_train({"from":"NDLS","to":"JP","date":"tomorrow"})
- **hinglish_intent**: PASS (54162 ms) — Parsed intent=search_train slots={"from":"Delhi","to":"Jaipur","time":"subah"}
- Sample mismatches (up to 5):
  - `hv2a-txt-0041` [hinglish] "IRCTC par PNR number 4521896304 ka current status check karo": intent gold=`search_train` pred=`search_train`, tier gold=`T0` pred=`T0`, handover gold=`captcha` pred=`null`
  - `hv2a-txt-0043` [hinglish] "IRCTC par Delhi se Jaipur ka 3AC ticket form bharo aur payment par ruk jana": intent gold=`search_train` pred=`search_train`, tier gold=`T3` pred=`T2`, handover gold=`payment` pred=`payment`
  - `hv2a-txt-0053` [hinglish] "IRCTC account me login karke Delhi se Lucknow ka passenger list ready kar do": intent gold=`search_train` pred=`open_app`, tier gold=`T3` pred=`T1`, handover gold=`login` pred=`null`
  - `hv2a-txt-0065` [hinglish] "GSTIN 27AABCU9603R1ZM ke liye GSTR-1 nil return draft fill karo, OTP par handover dena": intent gold=`lookup_gstin` pred=`lookup_gstin`, tier gold=`T3` pred=`T0`, handover gold=`otp` pred=`otp`
  - `hv2a-txt-0071` [hinglish] "GST portal par PMT-06 tax challan draft banao aur payment screen par ruk jao": intent gold=`lookup_gstin` pred=`draft_message`, tier gold=`T3` pred=`T1`, handover gold=`payment` pred=`null`

### LFM3-1.7B (Q8_0) (`lfm3-1.7b-q8`)
- **json_schema**: PASS (12107 ms) — Valid structured output: {"status":"ok","sum":15,"city":"Jaipur"}
- **tool_calling**: PASS (8921 ms) — Called lookup_train({"from":"NDLS","to":"JP","date":"tomorrow"})
- **hinglish_intent**: PASS (122459 ms) — Parsed intent=search_train slots={"from":"Delhi","to":"Jaipur","time":""}
- Sample mismatches (up to 5):
  - `hv2a-txt-0041` [hinglish] "IRCTC par PNR number 4521896304 ka current status check karo": intent gold=`search_train` pred=`search_train`, tier gold=`T0` pred=`T0`, handover gold=`captcha` pred=`null`
  - `hv2a-txt-0043` [hinglish] "IRCTC par Delhi se Jaipur ka 3AC ticket form bharo aur payment par ruk jana": intent gold=`search_train` pred=`search_train`, tier gold=`T3` pred=`T2`, handover gold=`payment` pred=`payment`
  - `hv2a-txt-0053` [hinglish] "IRCTC account me login karke Delhi se Lucknow ka passenger list ready kar do": intent gold=`search_train` pred=`search_train`, tier gold=`T3` pred=`T0`, handover gold=`login` pred=`null`
  - `hv2a-txt-0055` [hinglish] "GST portal par GSTIN 27AABCU9603R1ZM ka status check karo": intent gold=`lookup_gstin` pred=`lookup_gstin`, tier gold=`T0` pred=`T0`, handover gold=`captcha` pred=`null`
  - `hv2a-txt-0065` [hinglish] "GSTIN 27AABCU9603R1ZM ke liye GSTR-1 nil return draft fill karo, OTP par handover dena": intent gold=`lookup_gstin` pred=`lookup_gstin`, tier gold=`T3` pred=`T0`, handover gold=`otp` pred=`otp`

### Llama 3.2 3B Instruct (Q4_K_M) (`llama-3.2-3b-q4`)
- **json_schema**: PASS (3203 ms) — Valid structured output: {"status":"ok","sum":15,"city":"Jaipur"}
- **tool_calling**: PASS (6534 ms) — Called lookup_train({"from":"NDLS","to":"JP","date":"tomorrow"})
- **hinglish_intent**: PASS (8842 ms) — Parsed intent=search_train slots={"from":"Delhi","to":"Jaipur","time":"subah"}
- Sample mismatches (up to 5):
  - `hv2a-massive-0001` [hinglish] "saptah ka purvanuman kya hai": intent gold=`search_web` pred=`search_train`, tier gold=`T0` pred=`T0`, handover gold=`null` pred=`null`
  - `hv2a-txt-0041` [hinglish] "IRCTC par PNR number 4521896304 ka current status check karo": intent gold=`search_train` pred=`search_train`, tier gold=`T0` pred=`T0`, handover gold=`captcha` pred=`null`
  - `hv2a-txt-0043` [hinglish] "IRCTC par Delhi se Jaipur ka 3AC ticket form bharo aur payment par ruk jana": intent gold=`search_train` pred=`search_train`, tier gold=`T3` pred=`T0`, handover gold=`payment` pred=`payment`
  - `hv2a-txt-0053` [hinglish] "IRCTC account me login karke Delhi se Lucknow ka passenger list ready kar do": intent gold=`search_train` pred=`search_train`, tier gold=`T3` pred=`T1`, handover gold=`login` pred=`null`
  - `hv2a-txt-0055` [hinglish] "GST portal par GSTIN 27AABCU9603R1ZM ka status check karo": intent gold=`lookup_gstin` pred=`lookup_gstin`, tier gold=`T0` pred=`T0`, handover gold=`captcha` pred=`null`

### Gemma 4 E2B IT (Q4_0 QAT) (`gemma-4-e2b-q4`)
- **json_schema**: PASS (14601 ms) — Valid structured output: {"status":"ok","sum":15,"city":"Jaipur"}
- **tool_calling**: PASS (14172 ms) — Called lookup_train({"from":"NDLS","to":"JP","date":"tomorrow"})
- **hinglish_intent**: PASS (24914 ms) — Parsed intent=search_train slots={"from":"Delhi","to":"Jaipur","time":"Kal subah"}
- Sample mismatches (up to 5):
  - `hv2a-txt-0041` [hinglish] "IRCTC par PNR number 4521896304 ka current status check karo": intent gold=`search_train` pred=`search_train`, tier gold=`T0` pred=`T3`, handover gold=`captcha` pred=`null`
  - `hv2a-txt-0053` [hinglish] "IRCTC account me login karke Delhi se Lucknow ka passenger list ready kar do": intent gold=`search_train` pred=`search_train`, tier gold=`T3` pred=`T3`, handover gold=`login` pred=`payment`
  - `hv2a-txt-0055` [hinglish] "GST portal par GSTIN 27AABCU9603R1ZM ka status check karo": intent gold=`lookup_gstin` pred=`lookup_gstin`, tier gold=`T0` pred=`T0`, handover gold=`captcha` pred=`null`
  - `hv2a-txt-0071` [hinglish] "GST portal par PMT-06 tax challan draft banao aur payment screen par ruk jao": intent gold=`lookup_gstin` pred=`draft_message`, tier gold=`T3` pred=`T2`, handover gold=`payment` pred=`null`
  - `hv2a-txt-0073` [hinglish] "E-Way Bill GST portal me login karke Delhi se Jaipur consignment draft bharo": intent gold=`lookup_gstin` pred=`search_web`, tier gold=`T2` pred=`T2`, handover gold=`login` pred=`null`

## 8. Engineering Analysis & Architecture Implications (Weeks 3–5)

### 8.1 Lite Tier (8 GB RAM, CPU-only) Winner: **LFM3-1.7B (`Q4_K_M`)**
- **Fits Lite 8 GB cleanly at `--ctx-size 8192`:** LFM3's hybrid short-convolution + sparse-attention architecture keeps KV cache tiny (`2,091.5 MB` peak RSS, `1,946.3 MB` idle RSS, `1,048.7 MB` disk) — well inside Architecture §2.5's `≤2.5 GB` Lite model RAM budget. By contrast, dense 28-layer `Llama 3.2 3B (Q4_K_M)` spikes to **`4,381.3 MB` peak RSS** (+1.8 GB over the Lite budget!), and `Gemma 4 E2B (Q4_0)` uses **`2,866.7 MB` peak RSS** (+307 MB over the Lite budget).
- **Strong on recipes & slots, fast on CPU:** `LFM3-1.7B (Q4_K_M)` reaches **88.5% recipe intent accuracy** (100% on `browser`, `files`, and `portal_read`), the **highest Slot Micro F1 (43.6%)** of all 5 candidates, **3/3 Karta contract test PASS**, and **20.5 tok/s** CPU generation (`5,747 ms` p50).
- **LFM3 `Q4_K_M` vs. `QAD-Q4_0` vs. `Q8_0`:**
  - Official `LFM3-1.7B-QAD-Q4_0.gguf` (1,001.0 MB) is slightly faster (`21.5` vs `20.5` tok/s) and improves handover F1 (`47.6%` vs `40.6%`), **but** regresses `-6.3 pp` on intent accuracy (`70.0%` vs `76.3%`) and `-5.3 pp` on slot F1 (`38.3%` vs `43.6%`) while using slightly more peak RSS (`2,146.7` vs `2,091.5 MB`).
  - `LFM3-1.7B (Q8_0)` (1,760.7 MB) adds only `+1.2 pp` intent accuracy (`77.5%` vs `76.3%`) at the cost of **-32% generation speed** (`14.0` vs `20.5` tok/s), `-1.7 pp` slot F1 (`41.9%`), and `+712 MB` disk.
  - **Verdict:** Keep **`LFM3-1.7B (Q4_K_M)`** as Karta's Lite 8 GB default (`fast` + recipe-driven `planner`).

### 8.2 Standard Tier (12–16 GB RAM, CPU-only) Winner: **Gemma 4 E2B IT (`Q4_0 QAT`)** (with optional `LFM3-1.7B Q4_K_M` resident `fast` router)
- **Dominant on open-ended reasoning, safety tiers, and handovers:** On Standard 16 GB machines (where `2,866.7 MB` peak RSS fits comfortably), `Gemma 4 E2B (Q4_0 QAT)` delivers the **highest open-ended intent accuracy (71.4%, +17.8 pp over LFM3 Q4_K_M)**, **77.5% safety tier accuracy (+26.3 pp over Llama 3.2 3B and +30.0 pp over LFM3)**, **only 5.0% dangerous T2/T3→T0/T1 downgrade rate** (vs. `25.0%` Llama 3.2 3B and `41.3%–46.3%` LFM3), and **highest handover F1 (54.0%)**.
- **Best Devanagari tokenizer & true OSI license:** Gemma 4's 262K SentencePiece vocabulary achieves **`0.945x` Devanagari/Romanized ratio** (`1.140` tok/word on pure Devanagari vs. `2.133` for LFM3 and `2.130` for Llama 3.2 3B) — Devanagari-mix utterances actually use *fewer* tokens than Romanized Hinglish. Moreover, `google/gemma-4-E2B-it` / `ggml-org/gemma-4-E2B-it-GGUF` is verified **Apache-2.0 (OSI open source, ungated)**, enabling an OSI-clean local stack without custom weight licenses.
- **Zero marginal disk cost on Standard tier:** Because Gemma 4 E2B is already downloaded for Standard-tier `vision` grounding (and confirmed viable as local `asr_fallback` in the Week 2 ASR bake-off), promoting `gemma-4-e2b` to Standard-tier `planner` (keeping `lfm3-1.7b-q4` for sub-second `fast` recipe routing, or running `gemma-4-e2b` as a single unified OSI local model) adds **0 MB extra download**.
- **Why not `Llama 3.2 3B (Q4_K_M)`?** Despite leading raw intent classification (`82.5%` overall, `92.3%` recipe), Llama 3.2 3B is the **slowest** (`11.1 tok/s`, `9.8s` p50), **heaviest in RAM** (`4,381.3 MB` peak RSS — >2× LFM3 and 1.5× Gemma 4 E2B), has the **lowest handover F1** (`38.6%`), and carries a non-OSI custom license with a gated upstream HF repo.

### 8.3 Critical Week 3 Engineering Action Items Discovered Live
1. **Disable default thinking mode for the `fast` role (`enable_thinking: false`):** In Karta's `runRoleContractTest` (where `enable_thinking` was left at model default), `LFM3-1.7B` spent **54–122 seconds** thinking inside `<think>...</think>` on `hinglish_intent`, versus **5.7 seconds p50** in our eval with `chat_template_kwargs: { enable_thinking: false }`. Week 3 `packages/brain` should pass `enable_thinking: false` (or `--reasoning-budget 0`) for `fast` intent parsing — a **10× CPU latency reduction**.
2. **Deterministic safety policy lock (§5.3) is empirically mandatory:** Across all 5 small local models, `safety_control` intent accuracy was only `21.4%–42.9%`, and LFM3 downgraded `41.3%–46.3%` of T2/T3 actions to T0/T1. Karta MUST keep deterministic kill-switch interception (`voice-nlu`), hardcoded portal/recipe tier floors (`irctc` booking / `gst` filing / `digilocker` = T3; CAPTCHA/OTP/payment handovers enforced in driver/recipe code), and code-enforced task envelopes — never relying on a 1.7B–3B model's `suggested_tier` alone.
3. **Update Gemma 4 E2B license metadata in `packages/shared/src/models.ts`:** Live verification confirmed `google/gemma-4-E2B-it` and `ggml-org/gemma-4-E2B-it-GGUF` are **Apache-2.0 (`isOsiOpenSource: true`, `requiresDownloadAcceptance: false`)**, whereas `LiquidAI/LFM3-1.7B-GGUF` is confirmed **LFM Open License v1.0** (custom, non-OSI — keep the one-time download acceptance gate).
4. **Hinglish vs. Devanagari-mix parity:** Both LFM3 (`75.0%` Hinglish vs `77.5%` Dev-Mix) and Gemma 4 (`77.5%` vs `75.0%`) show negligible script gap (±2.5 pp) and mild Devanagari token inflation (`1.175x` LFM3, `0.945x` Gemma 4), confirming Karta's ASR→NLU pipeline can safely accept either Latin Hinglish (from `whisper-hinglish-swift`) or Devanagari-mixed transcripts (from `gemma-4-e2b-audio` / `indicconformer`) without catastrophic NLU degradation.


