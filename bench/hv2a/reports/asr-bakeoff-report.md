# Karta Week 2 — Hinglish & Hindi ASR Bake-Off Report

- **Date (UTC):** `2026-12-12T14:04:16Z`
- **Host Hardware:** `13th Gen Intel(R) Core(TM) i5-13420H` (8 cores: 4 P-cores + 4 E-cores, 12 logical threads), `15.7 GB RAM`, Intel UHD Graphics (**CPU-first**, 0% GPU offload, `--threads 4` pinned to P-cores)
- **OS & Runtime:** Windows 11 (`Windows-11-10.0.26100-SP0`), Python `3.12.10`, `faster-whisper==1.2.1` (`ctranslate2==4.9.2`), `onnxruntime==1.32.0`, `llama.cpp` `b13171` (`llama-server.exe` + `mtmd.dll`)
- **Machine-Readable Results:** [`asr-bakeoff-results.json`](asr-bakeoff-results.json)
- **Lite 8 GB Memory Budget (Architecture v6.1 §2.5):** Total local model RAM cap `~1.5–2.5 GB peak` with LFM3-1.7B Q4_K_M resident (`~1.3–1.4 GB` RSS) and ASR loaded on demand → ASR on-demand headroom **`<= 1,100 MB` Peak RSS** and **`<= 900 MB` Rust deployment artifact**.

---

## Executive Summary & Recommendations

Across **5 complete ASR architectures** evaluated head-to-head on **40 identical clips (297.6s of speech, 200 live CPU transcriptions)** spanning **all 6 Week 2 corpora** (`hv2a_synth`, `mucs`, `logatra`, `lahaja`, `indicvoices`, `kathbath`), we measured clear separation across accuracy, script fidelity, CPU latency, and RAM footprint:

| Karta Tier | Recommended ASR | License | Rust Deployment Path & Size | Measured CPU Highlights |
|---|---|---|---|---|
| **Lite (8 GB RAM, CPU-only)** | **`whisper-hinglish-swift`** (`Oriserve/Whisper-Hindi2Hinglish-Swift`) | Apache-2.0 | `whisper-rs` GGML Q5_1 (**~57 MB**) or `ort` ONNX int8 (~152 MB) | **30.1% `WER_norm`** overall, **8.7% `WER_norm`** on HV2A commands (**7.0% clean → 14.0% noisy Telegram Opus**), **0.373x RTF** (fastest), **2.4s p50**, **404 MB Peak RSS**, 100% Romanized Latin output |
| **Standard (12–16 GB RAM, CPU-only)** | Primary: **`whisper-hinglish-swift`** + `asr_fallback`: **`gemma-4-e2b-audio`** | Apache-2.0 | `whisper-rs` (~57 MB) + `llama-server` (`libmtmd`, **0 MB extra disk** — reuses Standard-tier `vision` Gemma 4 E2B + `mmproj`) | Combines ultra-low-latency Romanized Hinglish commands (`0.373x` RTF, `404 MB`) with Gemma 4 E2B's strong long-form & pure-Hindi accuracy (`28.4%` Logatra, `5.3%` Kathbath, `18.0%` Lahaja, `0.488x` RTF) for hard audio (`asr_fallback` role in §2.4) |
| **GPU Boost (Vulkan / CUDA / DirectML)** | **`whisper-hinglish-apex`** (`Oriserve/Whisper-Hindi2Hinglish-Apex`) | Apache-2.0 | `whisper-rs` GGML Q5_0 (**~547 MB**) | **#1 accuracy overall (`21.3% WER_norm`, `10.5% CER_norm`)** and **4.7% `WER_norm`** on HV2A commands (`7.0%` noisy Telegram), **21.4%** Logatra — requires GPU offload (or `whisper.cpp --audio-ctx` truncation) because 30s-padded CPU inference is **4.41x RTF (`34.2s` p50)** |
| **Optional Pure-Hindi Profile (Devanagari)** | **`indicconformer-hi-onnx`** (`AI4Bharat IndicConformer-hi CTC int8`) | MIT | Pure **`ort` + DirectML** (**131.3 MB** ONNX int8) | **Unbeatable on pure Hindi:** **1.8% WER** (`0.3% CER`) on Kathbath, **8.0%** Lahaja, **11.9%** IndicVoices at **0.556x RTF** and **676 MB Peak RSS** — unsuitable as primary Hinglish ASR because its 256-token Devanagari vocab cannot emit Latin UI terms (`50.0% WER_norm` HV2A) |
| **Rejected** | Stock **`whisper-small`** (OpenAI / Systran CT2 int8) | MIT | `whisper-rs` GGML Q5_1 (181.3 MB) | **Rejected:** catastrophic greedy Hindi repetition loops (**113.6% `WER_norm`**, 264% Lahaja, 193% noisy Telegram) and slower-than-real-time CPU latency (**1.857x RTF**, `10.5s` p50) |

---

## 1. Mandatory `(verify)` Verdict: Gemma 4 E2B Audio

> **Verdict: CONFIRMED LIVE-SUPPORTED on Windows CPU via `llama.cpp` `llama-server` (`libmtmd`) — viable for Standard (16 GB) tier as `asr_fallback` (0 MB extra disk alongside vision), NOT viable for Lite (8 GB) tier (`3,680 MB` Peak RSS).**

Verified directly from **three primary upstream + live runtime sources**:

1. **Model architecture (`google/gemma-4-E2B-it/config.json`, Apache-2.0, ungated):**
   - `architectures: ["Gemma4ForConditionalGeneration"]`, `model_type: "gemma4"`.
   - Native `audio_config`: `model_type: "gemma4_audio"`, 12 encoder layers (`num_hidden_layers: 12`, `hidden_size: 1024`, `num_attention_heads: 8`, `conv_kernel_size: 5`, `subsampling_conv_channels: [128, 32]`, `output_proj_dims: 1536`), with dedicated audio tokens (`audio_token_id: 258881`, `boa_token_id: 256000`, `eoa_token_id: 258883`).
2. **Official GGUF + unified projector (`ggml-org/gemma-4-E2B-it-GGUF`, Apache-2.0, ungated):**
   - `gemma-4-E2B-it-Q4_0.gguf`: **2,709.8 MiB** (`2,841,481,184` bytes).
   - `mmproj-gemma-4-E2B-it-Q8_0.gguf`: **531.5 MiB** (`557,368,096` bytes; `n_tensors = 1411`), exported directly by `llama.cpp/convert_hf_to_gguf.py` containing **both** vision (`v.*`) and audio (`a.blk.*`, Q8_0) encoder weights, plus Jinja chat-template mappings for `type in ['audio', 'input_audio'] -> '<|audio|>'`.
   - Total disk footprint: **3,241.4 MB** (`~3.17 GiB`).
3. **Live Windows CPU inference (`llama.cpp` `b13171`, `llama-server.exe --mmproj mmproj-gemma-4-E2B-it-Q8_0.gguf --jinja --ctx-size 4096 --threads 4`):**
   - Server startup log excerpt (recorded verbatim in `asr-bakeoff-results.json`):
     ```text
     W init_audio: audio input is in experimental stage and may have reduced quality:
     I srv    load_model: loaded multimodal model, '...\mmproj-gemma-4-E2B-it-Q8_0.gguf'
     ```
   - Accepts OpenAI-compatible `POST /v1/chat/completions` payloads containing `{"type": "input_audio", "input_audio": {"data": "<base64-wav>", "format": "wav"}}` with `chat_template_kwargs: {"enable_thinking": false}` and **0/40 runtime errors**.
   - **Measured performance (40 clips / 297.6s audio):** `WER_norm = 33.3%`, **`WER_raw = 52.7%` (best raw WER of all 5 models)**, `CER_norm = 18.6%`, **`RTF = 0.488x`** (2x faster than real time on CPU — **no 30-second padding tax**, encoding only ~25 tokens per actual second of speech!), **`p50 = 2,568 ms`**, **`Peak RSS = 3,680 MB`**.
   - **Architectural implication:** Because Gemma 4 E2B + `mmproj` is *already* planned for the Standard (16 GB) tier's `vision` role (Architecture §2.5), enabling its native audio path gives Standard-tier users a fast (`0.49x` RTF), high-accuracy pure-Hindi + YouTube-Hinglish `asr_fallback` at **zero incremental disk cost**. However, its `3,680 MB` RSS disqualifies it from Lite 8 GB, and by default it writes English words in Devanagari (`पेट्रोल और डीजल... सर्च करो`) unless explicitly steered by prompt.

---

## 2. Candidate Inventory & Rust Deployment Paths

All 5 head-to-head candidates are **ungated** and **OSI-licensed** (MIT or Apache-2.0):

| Candidate ID | Benchmark Artifact (HF Repo) | License | Bench Disk (MB) | Rust Host Deployment Path (§3) | Rust Deploy Artifact & Size | Lite 8 GB Fit? |
|---|---|---|---:|---|---|---:|
| `whisper-hinglish-swift` | `TM420/sanketra-oriserve-swift-ct2` (from `Oriserve/Whisper-Hindi2Hinglish-Swift`, 74M base) | Apache-2.0 | 77.6 | `whisper-rs` (GGML) or `ort` (ONNX) | GGML Q5_1 **~57 MB** (or ONNX int8 ~152 MB) | **Yes** |
| `indicconformer-hi-onnx` | `OpenVoiceOS/ai4bharat-indicconformer-hi-onnx` (`model.int8.onnx` + `vocab.txt`, NeMo CTC) | MIT | 131.3 | **`ort` (ONNX Runtime + DirectML)** | `model.int8.onnx` **131.3 MB** | **Yes** |
| `whisper-small` | `Systran/faster-whisper-small` (244M multilingual CT2 int8) | MIT | 463.7 | `whisper-rs` (GGML) or `ort` (ONNX) | `ggml-small-q5_1.bin` **181.3 MB** | **Yes** (RAM only; rejected on quality/speed) |
| `whisper-hinglish-apex` | `abhayhadez/anchor-hinglish-apex-ct2` (from `Oriserve/Whisper-Hindi2Hinglish-Apex`, 809M turbo) | Apache-2.0 | 781.2 | `whisper-rs` (GGML, GPU offload) | GGML Q5_0 **~547 MB** | **No** (`1,651 MB` RSS) |
| `gemma-4-e2b-audio` | `ggml-org/gemma-4-E2B-it-GGUF` (`Q4_0` + `mmproj Q8_0`) | Apache-2.0 | 3,241.4 | `llama-server` (`libmtmd`, shared w/ vision) | `Q4_0` (2,710 MB) + `mmproj Q8_0` (531 MB) | **No** (`3,680 MB` RSS) |

*Additional diagnostic probe:* Stock `mobiuslabsgmbh/faster-whisper-large-v3-turbo` (MIT, 1,546.5 MB CT2 / 547.4 MB GGML Q5_0) was also verified on a 4-clip diagnostic probe (`hv2a_synth=2, mucs=1, kathbath=1`; `WER_norm = 28.6%`, `Peak RSS = 1,898.2 MB`, `fits_lite_8gb = False`). Its full 40-clip pass was omitted after the identical-architecture `whisper-hinglish-apex` already proved 809M `large-v3-turbo` hits `RTF = 4.41x` (`34.2s` p50) on CPU-only hardware.

---

## 3. Datasets & Methodology

### Evaluation Corpora (All 6 Week 2 Datasets — 40 Stratified Clips, 297.6s Audio)

| Dataset | Source & License | Domain / Role | Full Pool Ready | Clips Evaluated | Audio (s) | Augmentations |
|---|---|---|---:|---:|---:|---|
| `hv2a_synth` | Karta HV2A v0 (`edge-tts`, 5 Indian neural voices, CC BY 4.0 manifest) | Hinglish desktop & Indian portal voice commands | 2,000 (128 paired eval subset) | **16** (4 matched utterances × 4 augs) | 88.7 | `clean:4`, `ambient_noise:4`, `telegram_opus:4`, `noisy_telegram:4` |
| `mucs` | OpenSLR 104 / MUCS 2021 `Hindi-English` test (CC BY-SA 4.0) | Real code-switched Hindi-English software tutorials | 150 | **6** | 43.0 | `clean:6` |
| `logatra` | `CooledNik/logatra-benchmark` `heldout_yt.silver` (CC BY 3.0) | Real held-out YouTube code-switched Hinglish (~22–25s clips) | 132 | **4** | 94.2 | `clean:4` |
| `lahaja` | `ai4bharat/Lahaja` `test` (CC BY 4.0 / HF gated) | Multi-accent Hindi speech | 50 | **5** | 23.5 | `clean:5` |
| `indicvoices` | `ai4bharat/IndicVoices` `hindi/valid` (CC BY 4.0 / HF gated) | Spontaneous conversational Hindi | 50 | **5** | 29.2 | `clean:5` |
| `kathbath` | `ai4bharat/Kathbath` `hindi/valid` (CC BY 4.0 / HF gated) | Clean read Hindi baseline | 50 | **4** | 19.0 | `clean:4` |
| **Total** | | | **2,382** | **40** | **297.6** | |

### Measurement Rigor & Script-Normalized Hinglish Metrics
- **Isolated per-model processes:** Each model executes inside a fresh child subprocess (`asr_bakeoff.py --_worker-model`) with CPU serialized exclusively against `llm-bench`, measuring exact OS kernel Peak Working Set (`PeakWorkingSetSize` via `psutil` / Win32 `GetProcessMemoryInfo` on the worker or `llama-server.exe` PID).
- **Dual WER/CER reporting (`asr_metrics.py`, 13/13 `pytest` passing including `jiwer` parity):**
  - **`WER_raw` / `CER_raw`**: Unicode NFC, Devanagari digits `०-९ -> 0-9`, punctuation stripping (preserving Devanagari combining marks), lowercase, whitespace collapse. **Preserves script differences** so Devanagari vs. Romanized mismatches remain transparent.
  - **`WER_norm` / `CER_norm`**: Applies rule-based Devanagari-to-Roman transliteration with Hindi schwa deletion plus conservative phonetic canonicalization (`aa/a`, `ee/i`, `oo/u`, `ph/f`, `w/v`, geminate/aspirate collapsing, common postpositions `mein/me`, `hain/hai`, `nahin/nahi`) **identically to both reference and hypothesis**, ensuring cross-script outputs are evaluated fairly without masking real semantic errors.
- **Whisper CPU optimization finding:** Initial probing proved that on Intel hybrid i5-13420H (4 P-cores + 4 E-cores), `--threads 4` outperforms `--threads 8` by ~20% (avoiding E-core OpenMP barrier stalls), and passing `language="hi"` cuts `faster-whisper` latency exactly **2.0x** (`8.75s` vs. `17.45s` on `whisper-small`) by eliminating the redundant 30-second language-detection encoder pass. All Whisper candidates ran with `beam_size=1, temperature=0.0, without_timestamps=True, language="hi", cpu_threads=4`.

---

## 4. Overall Head-to-Head Results (100% Live CPU Measurements)

All 5 models evaluated on the **exact same 40 clips (297.6s audio)**, **0 errors**:

| Candidate | License | `WER_raw` | `CER_raw` | **`WER_norm`** | `CER_norm` | **RTF** | p50 (ms) | p95 (ms) | Peak RSS (MB) | Rust Deploy Size | Lite 8 GB? |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| **`whisper-hinglish-apex`** | Apache-2.0 | 68.3% | 57.8% | **21.3%** | **10.5%** | 4.409x | 34,150 | 36,544 | 1,651 | ~547 MB (`whisper-rs`) | No |
| **`whisper-hinglish-swift`** | Apache-2.0 | 73.5% | 61.4% | **30.1%** | **17.4%** | **0.373x** | **2,439** | **5,082** | **404** | **~57 MB** (`whisper-rs`) | **Yes** |
| **`gemma-4-e2b-audio`** | Apache-2.0 | **52.7%** | **45.2%** | **33.3%** | **18.6%** | **0.488x** | **2,568** | 11,792 | 3,680 | 3,241 MB (`llama-server`, shared w/ vision) | No |
| **`indicconformer-hi-onnx`** | MIT | 57.4% | 49.6% | **40.8%** | **23.7%** | 0.556x | 2,809 | 12,898 | 676 | **131 MB** (`ort` + DirectML) | **Yes** |
| **`whisper-small`** | MIT | 124.2% | 97.1% | **113.6%** | 70.4% | 1.857x | 10,517 | 22,555 | 713 | 181 MB (`whisper-rs`) | Yes (RAM) |

### Key Structural Finding: The Whisper 30-Second Encoder Padding Tax
Whisper architectures always pad short 3–6 second commands to **30.0 seconds (3,000 mel frames)**. On `whisper-hinglish-apex` (32-layer 1280-dim encoder), this creates a **fixed ~27–35s CPU floor** regardless of utterance length (`RTF = 6.42x` on 5.5s HV2A commands vs. `1.29x` on 23.5s Logatra clips). In contrast:
- **`whisper-hinglish-swift`** (6-layer 512-dim base encoder) absorbs the 30s pass in **~2.4s p50** (`0.373x` overall RTF; `0.194x` on Logatra). In Rust (`whisper-rs`), setting `--audio-ctx` proportionally to VAD speech duration can cut short-command latency further toward `<1.0s`.
- **`indicconformer-hi-onnx`** (`ort`) and **`gemma-4-e2b-audio`** (`llama-server`) scale **linearly with actual speech length** (no 30s padding), keeping `p50` latency at `2.6–2.8s` on 5s commands (`0.48–0.56x` RTF).

---

## 5. Per-Dataset & Augmentation Breakdown

### 5.1 HV2A Synthetic Hinglish Commands (`hv2a_synth` — 16 paired clips, 88.7s)

| Candidate | `WER_raw` | **`WER_norm`** | `CER_norm` | RTF | p50 (ms) | Output Scripts |
|---|---:|---:|---:|---:|---:|---|
| `whisper-hinglish-apex` | **9.9%** | **4.7%** | **3.0%** | 6.418x | 35,794 | `latin: 16` |
| **`whisper-hinglish-swift`** | **13.4%** | **8.7%** | **5.2%** | **0.494x** | **2,429** | **`latin: 16`** |
| `gemma-4-e2b-audio` | 98.8% | 41.3% | 19.6% | 0.477x | 2,533 | `devanagari: 12, mixed: 4` |
| `indicconformer-hi-onnx` | 105.2% | 50.0% | 22.7% | 0.533x | 2,874 | `devanagari: 16` |
| `whisper-small` | 126.2% | 85.5% | 42.7% | 1.985x | 10,147 | `devanagari: 13, mixed: 3` |

#### Paired Augmentation Robustness (`hv2a_synth` — `WER_norm` and `RTF`)
All 4 augmentations are evaluated on the **exact same 4 base utterances** (16 paired clips):

| Candidate | `clean` | `ambient_noise` (10–18 dB SNR) | `telegram_opus` (16–24 kbps) | `noisy_telegram` (noise + Opus) | Clean → Worst Delta |
|---|---:|---:|---:|---:|---:|
| `whisper-hinglish-apex` | 4.7% (6.45x) | 2.3% (6.72x) | 4.7% (6.27x) | **7.0%** (6.22x) | **+2.3 pp** |
| **`whisper-hinglish-swift`** | **7.0%** (0.47x) | **7.0%** (0.63x) | **7.0%** (0.44x) | **14.0%** (0.44x) | **+7.0 pp** |
| `gemma-4-e2b-audio` | 39.5% (0.47x) | 41.9% (0.49x) | 39.5% (0.48x) | 44.2% (0.47x) | +4.7 pp |
| `indicconformer-hi-onnx` | 44.2% (0.53x) | 53.5% (0.54x) | 48.8% (0.52x) | 53.5% (0.53x) | +9.3 pp |
| `whisper-small` | 53.5% (1.72x) | 48.8% (2.08x) | 46.5% (1.80x) | **193.0%** (2.34x) | +139.5 pp (loops) |

### 5.2 Real Code-Switched Hinglish Corpora (`mucs` & `logatra`)

| Dataset | Candidate | `WER_raw` | **`WER_norm`** | `CER_norm` | RTF | p50 (ms) | Output Scripts |
|---|---|---:|---:|---:|---:|---:|---|
| **`mucs`** (6 clips, 43.0s) | **`whisper-hinglish-swift`** | 93.5% | **62.3%** | 39.1% | **0.344x** | **2,245** | `latin: 6` |
| | `whisper-hinglish-apex` | 93.5% | 63.6% | **38.9%** | 3.945x | 27,870 | `latin: 6` |
| | `gemma-4-e2b-audio` | **74.0%** | 66.2% | 45.1% | 0.442x | 2,321 | `devanagari: 5, latin: 1` |
| | `indicconformer-hi-onnx` | 79.2% | 74.0% | 52.1% | 0.542x | 2,586 | `devanagari: 6` |
| | `whisper-small` | 175.3% | 175.3% | 100.5% | 2.192x | 15,356 | `devanagari: 6` |
| **`logatra`** (4 clips, 94.2s) | **`whisper-hinglish-apex`** | 77.9% | **21.4%** | **9.1%** | 1.292x | 30,340 | `latin: 4` |
| | **`gemma-4-e2b-audio`** | **33.4%** | **28.4%** | **16.1%** | 0.512x | 11,898 | `devanagari: 2, mixed: 2` |
| | `whisper-hinglish-swift` | 87.6% | 38.1% | 24.3% | **0.194x** | **4,720** | `latin: 4` |
| | `indicconformer-hi-onnx` | 50.5% | 45.5% | 28.1% | 0.579x | 13,282 | `devanagari: 4` |
| | `whisper-small` | 90.6% | 90.0% | 67.0% | 0.949x | 22,369 | `devanagari: 4` |

> **MUCS Data Quality Observation:** Inspection of the 6 sampled MUCS clips revealed that 1 long 20.0s clip (`mucs2021_*`, Xfig tutorial) in the upstream `CooledNik/logatra-benchmark` MUCS mirror has a segment-boundary offset between audio and reference text (audio starts mid-sentence and continues into the next sentence), inflating all 5 models' `mucs` WER uniformly by ~40+ percentage points. On the other 5 aligned 4–5s MUCS software-tutorial clips (e.g. *"यहाँ हमने register integer variable घोषित किया है"*, *"प्रस्तुति से बाहर आने के लिए escape की दबाएँ"*, *"उदाहरणस्वरुप : मैं cursor को oxygen पर रखूँगी"*), both `whisper-hinglish-swift` and `whisper-hinglish-apex` produced near-verbatim Latin Hinglish transcripts preserving exact UI/programming tokens (`register integer variable`, `escape`, `cursor`, `oxygen`).

### 5.3 Real Pure-Hindi Corpora (`lahaja`, `indicvoices`, `kathbath`)

| Dataset | Candidate | `WER_raw` | **`WER_norm`** | `CER_norm` | RTF | p50 (ms) | Output Scripts |
|---|---|---:|---:|---:|---:|---:|---|
| **`lahaja`** (5 clips, 23.5s, multi-accent) | **`indicconformer-hi-onnx`** | **16.0%** | **8.0%** | **2.9%** | 0.535x | 2,095 | `devanagari: 5` |
| | **`gemma-4-e2b-audio`** | 38.0% | **18.0%** | 9.2% | **0.475x** | **2,072** | `devanagari: 3, latin: 2` |
| | `whisper-hinglish-swift` | 100.0% | 20.0% | 8.4% | 0.485x | 2,296 | `latin: 5` |
| | `whisper-hinglish-apex` | 100.0% | 20.0% | 8.4% | 5.883x | 27,135 | `latin: 5` |
| | `whisper-small` | 266.0% | 264.0% | 156.7% | 3.414x | 21,143 | `devanagari: 5` |
| **`indicvoices`** (5 clips, 29.2s, spontaneous) | **`indicconformer-hi-onnx`** | **13.6%** | **11.9%** | **4.7%** | 0.600x | 2,857 | `devanagari: 5` |
| | `whisper-hinglish-apex` | 100.0% | 27.1% | 12.5% | 5.872x | 34,887 | `latin: 5` |
| | **`whisper-hinglish-swift`** | 103.4% | 30.5% | 11.8% | **0.432x** | **2,446** | `latin: 5` |
| | `gemma-4-e2b-audio` | 45.8% | 32.2% | 15.2% | 0.468x | 2,926 | `devanagari: 4, latin: 1` |
| | `whisper-small` | 176.3% | 174.6% | 123.6% | 2.389x | 10,635 | `devanagari: 5` |
| **`kathbath`** (4 clips, 19.0s, read speech) | **`indicconformer-hi-onnx`** | **1.8%** | **1.8%** | **0.3%** | 0.543x | 2,754 | `devanagari: 4` |
| | **`gemma-4-e2b-audio`** | 5.3% | **5.3%** | **1.3%** | 0.571x | 2,833 | `devanagari: 4` |
| | `whisper-hinglish-apex` | 100.0% | 8.8% | 1.7% | 7.454x | 35,382 | `latin: 4` |
| | `whisper-hinglish-swift` | 100.0% | 17.5% | 4.0% | **0.536x** | **2,561** | `latin: 4` |
| | `whisper-small` | 47.4% | 43.9% | 13.8% | 2.263x | 10,818 | `devanagari: 4` |

---

## 6. Qualitative Error & Script Analysis (Real Transcripts)

| Sample & Reference | `whisper-hinglish-swift` | `whisper-hinglish-apex` | `gemma-4-e2b-audio` | `indicconformer-hi-onnx` | `whisper-small` |
|---|---|---|---|---|---|
| **HV2A (`ambient_noise`, 4.2s):** *"Manager ko leave application email bhej do"* | `Manager ko leave application email bhej do.` (exact!) | `Manager ko leave application email bhej do.` (exact!) | `मैंने मैनेजर को लीव एप्लीकेशन ईमेल भेज दो` (Devanagari English) | `मैनेजर को लीव एप्लीकेेशन ईमेल भेज दो` (Devanagari only) | `मैनेजर को लीब अप्लिकेशन एमेल बेज दो` (garbled) |
| **MUCS (5.0s):** *"प्रस्तुति से बाहर आने के लिए escape की दबाएँ"* | `Prastuti se baahar aane ke lie escape ki dabaen.` | `Prastuti se baahar aane ke lie escape ki davaen.` | `प्रस्तुति से बाहर आने के लिए एस्केप की दवाएं` | `प्रस्तुति से बाहर आने के लिए स्केप की दवाएं` | `पस्तुती से बाहर आने के लिए एस्केप की दवाये एकुछ` |
| **Lahaja (5.4s):** *"जो फ़ैशन के ट्रेंड्स है वह चेंज वह बहुत बदलते रहते हैं हर दिन"* | `Jo fashion ke trends hai vah change vah bahut badlate rahte hain har din.` | `Jo fashion ke trends hai vah change vah bahut badlate rahte hain har din.` | `जो फैशन के ट्रेंड्स हैं वो चेंज वो बहुत बदलते रहते हैं हर दिन` | `जो फैशन के ट्रेंड्स हैं वो चेंज वो बहुत बदलते रहते हैं हर दिन` | `तो तो तो तो तो तो ...` (**repetition loop!**) |
| **Kathbath (4.9s):** *"पार्टी ने कहा कि इसका निर्णय कानूनी प्रक्रिया के जरिए ही किया जा सकता है"* | `Party ne kaha ki iska nirnay kaanooni prakriya ke jarie hi kiya ja sakta hai.` | `Party ne kaha ki iska nirnay kaanooni prakriya ke jarie hi kiya ja sakta hai.` | `पार्टी ने कहा कि इसका निर्णय कानूनी प्रक्रिया के जरिए ही किया जा सकता है।` | `पार्टी ने कहा कि इसका निर्णय कानूनी प्रक्रिया के जरिए ही किया जा सकता है` | `पाटी ने कहा कि इसका नणने कानुनी प्रक्रिया के जर्ये ही किया जा सकता है` |

### Why Romanized Hinglish Output Matters Downstream for Karta
In Karta's pipeline (`voice::asr -> fast role LFM3-1.7B`), transcripts feed directly into the local 1.7B LLM for intent/slot extraction and UI target matching (`Notepad`, `DigiLocker`, `GSTIN`, `escape`, `cursor`, `email`). Models that output **Romanized Latin Hinglish** (`whisper-hinglish-swift`, `whisper-hinglish-apex`) provide two compounding advantages over Devanagari-only models (`indicconformer-hi-onnx`, default-prompt `gemma-4-e2b-audio`):
1. **Exact Latin UI/portal entity preservation** (`escape`, `cursor`, `email`, `leave application`, `Petrol`, `diesel`) without Devanagari transliteration drift (`एस्केप`, `ईमेल`, `स्केप`).
2. **Lower downstream Lite-tier LLM token overhead:** In Karta's Week 2 tokenizer fertility measurements (`local-model-bakeoff-report.md`), Devanagari-mixed utterances inflate `LFM3-1.7B` token counts by **1.175x** (`19.47` vs. `16.57` tokens/utterance; pure Devanagari `2.133` vs. `1.676` tokens/word) and `Llama 3.2 3B` by **1.171x** (while `Gemma 4 E2B`'s 262K vocab is `0.945x`, making Devanagari slightly more compact for Standard-tier `gemma-4-e2b-audio` fallback). Keeping Lite-tier `whisper-hinglish-swift` in Romanized Latin saves ~15–21% input tokens on resident `LFM3-1.7B`.

---

## 7. Actionable Week 8–9 Engineering Plan (`karta-native-host`)

1. **Ship `Oriserve/Whisper-Hindi2Hinglish-Swift` (Apache-2.0) as Karta's default local ASR** via `whisper-rs` (`ggml-q5_1`, ~57 MB disk, ~400 MB on-demand RSS — easily fits Lite 8 GB and Standard 16 GB tiers). Convert the Apache-2.0 weights directly from `Oriserve/Whisper-Hindi2Hinglish-Swift` with SHA-256 verification and enable `whisper.cpp`'s short-window `--audio-ctx` optimization after Silero VAD trimming to bring typical 3–5s command latency below `1.0s` on CPU.
2. **Wire Gemma 4 E2B Audio (`llama-server` + `mmproj-gemma-4-E2B-it-Q8_0.gguf`) as Standard-tier local `asr_fallback` (§2.4):** zero extra download for 16 GB users who already pull Gemma 4 E2B for `vision`, triggered only when primary Whisper confidence is low or audio exceeds 15s of dense accented Hindi/Hinglish (using an explicit Romanized-Hinglish system prompt).
3. **Offer `Oriserve/Whisper-Hindi2Hinglish-Apex` (Apache-2.0, ~547 MB GGML Q5_0) on GPU Boost systems** (Vulkan/CUDA offload) for users wanting peak `4.7% WER_norm` Hinglish command accuracy.
4. **Keep `OpenVoiceOS/ai4bharat-indicconformer-hi-onnx` (MIT, 131.3 MB `ort` ONNX)** as an optional pure-Hindi (Devanagari) `ort` profile for regional-accent pure-Hindi speakers.
