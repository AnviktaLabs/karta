# HV2A v0 — Hinglish Voice-to-Action Benchmark Dataset Card

| Field | Value |
|---|---|
| **Dataset Name** | **HV2A** (*Hinglish Voice-to-Action Benchmark*) |
| **Release Version** | `0.1.0` (Frozen v0 release) |
| **Publisher** | Anvikta Labs (`anvikta-labs/karta`) |
| **Data & Manifest License** | **CC BY 4.0** ([`../../LICENSE-DATA`](../../LICENSE-DATA)) |
| **Scripts & Harness License** | **Apache-2.0** ([`../../LICENSE`](../../LICENSE)) |
| **Redistributes Third-Party Audio?** | **No** (`redistributes_third_party_audio: false`) |
| **Contains Real PII?** | **No** (`contains_real_pii: false` — all identifiers are synthetic test fixtures) |
| **Frozen Benchmark Manifest** | [`manifests/hv2a_v0_benchmark.jsonl`](manifests/hv2a_v0_benchmark.jsonl) (`25` stratified voice-to-action items, `149.328s` audio) |
| **Release Metadata & Checksums** | [`manifests/hv2a_v0_release.json`](manifests/hv2a_v0_release.json) |

---

## 1. Overview & Motivation

**HV2A v0** is the official voice-to-action evaluation suite for **Karta** (Architecture v6.1 §7, §7.1, §7.2), measuring end-to-end Hindi/Hinglish voice command execution on Windows across:

1. **Speech Recognition & Robustness** — four acoustic/codec profiles (`clean`, `ambient_noise`, `telegram_opus`, `noisy_telegram`) across **five Indian neural speakers** (`hi-IN` and `en-IN`).
2. **Hinglish NLU & Safety-Tier Grounding** — Romanized Hinglish and Devanagari-mix utterances mapped to strict action intents, slots, safety tiers (`T0`–`T3`), and mandatory human handovers (`otp`, `captcha`, `login`, `payment`).
3. **End-to-End Task Execution** — **25 stratified voice-triggered tasks** (`15 recipe` + `10 open_ended`) spanning all five Karta execution domains (`browser`, `desktop`, `files`, `portals_read`, `portals_submit`), including **all five Indian citizen portals** (`IRCTC`, `GST`, `DigiLocker`, `UMANG`, `Parivahan`) executed against local mock replicas in `bench/mock-portals/`.

---

## 2. Corpus Breakdown (Synthetic + Real-Human Split)

| Component | Artifact / Source | Count | License | Tracked in Git? |
|---|---|---:|---|---|
| **Frozen HV2A v0 Benchmark** | `manifests/hv2a_v0_benchmark.jsonl` | **25** voice tasks (`149.3s`) | **CC BY 4.0** | Manifest only (WAVs local & gitignored) |
| **HV2A Text Intent Pool** | `manifests/hv2a_text_intents_v0.jsonl` | **250** Hinglish + Devanagari-mix intents | **CC BY 4.0** | Manifest only |
| **HV2A Synthetic Audio Pool** | `manifests/hv2a_audio_manifest_v0.jsonl` | **2,000** WAV clips (`192.0 min`, 16 kHz mono PCM) | **CC BY 4.0** (manifest) | Manifest only (`bench/hv2a/audio/` gitignored) |
| **Paired ASR Eval Subset** | `eval_subset == true` in audio manifest | **128** paired clips (`32 × 4` profiles) | **CC BY 4.0** (manifest) | Manifest only |
| **Real-Human Smoke Split** | MUCS 2021 (4 speakers: `RC-01`–`RC-04`) + Logatra held-out (`LOGATRA-01`) | **5** reference IDs | Upstream (`CC BY-SA 4.0` / `CC BY 3.0`) | Reference IDs only; zero audio redistributed |
| **Interactive Live-Mic Smoke** | `karta voice record-smoke --count 4` | **3–4** commands per human tester | Local user session | Never uploaded or committed |

### Upstream External Corpora Inventory (`manifests/datasets.json`)

No third-party audio or raw corpora are committed to this repository. Users fetch upstream corpora directly from their official sources into gitignored `bench/hv2a/data/` using `scripts/download_datasets.py`:

| ID | Dataset | Role | Modality | Language | Splits | Access | Upstream License |
|---|---|---|---|---|---|---|---|
| `massive` | Amazon MASSIVE (`hi-IN`) | Intent text seeds rewritten into Hinglish | Text | `hi-IN` | `train`, `validation`, `test` | Public | CC BY 4.0 |
| `mucs` | MUCS 2021 Hindi-English (OpenSLR 104) | Real code-switched Hinglish ASR & 4-speaker real-human smoke | Audio | `hi-en` | `test` | Public | CC BY-SA 4.0 |
| `lahaja` | AI4Bharat Lahaja | Multi-accent Hindi ASR robustness | Audio | `hi` | `test` | Auto-gated (HF) | CC BY 4.0 |
| `indicvoices` | AI4Bharat IndicVoices (`hindi`) | Spontaneous conversational Hindi ASR | Audio | `hi` | `valid` | Auto-gated (HF) | CC BY 4.0 |
| `kathbath` | AI4Bharat Kathbath (`hindi`) | Clean read Hindi ASR baseline | Audio | `hi` | `valid` | Auto-gated (HF) | CC BY 4.0 |
| `logatra` | Logatra Benchmark (`heldout`) | Held-out 2026 Hinglish YouTube ASR evaluation | Audio | `hi-en` | `heldout` | Public | CC BY 3.0 (audio) / MIT (code) |

---

## 3. Frozen 25-Item Stratification (`hv2a_v0_benchmark.jsonl`)

### By Target Task Category & Recipe/Open-Ended Tag

| Target Category | Recipe | Open-Ended | Total | Portal Coverage |
|---|---:|---:|---:|---|
| `browser` | 0 | 5 | **5** | — |
| `desktop` | 3 | 2 | **5** | — |
| `files` | 2 | 3 | **5** | — |
| `portals_read` | 5 | 0 | **5** | IRCTC, GST, DigiLocker, UMANG, Parivahan |
| `portals_submit` | 5 | 0 | **5** | IRCTC, GST, DigiLocker, UMANG, Parivahan |
| **Total** | **15** | **10** | **25** | **All 5 Indian portals (Read + Submit)** |

### By Audio Profile (`audio_profile`)

| Audio Profile | Codec / Augmentation | Count |
|---|---|---:|
| `clean` | 16 kHz mono `pcm_s16le` | **7** |
| `ambient_noise` | 16 kHz mono `pcm_s16le` + room echo & calibrated SNR (`11.9–16.7 dB`) | **6** |
| `telegram_opus` | `libopus` VoIP roundtrip (`16–24 kbps`) | **6** |
| `noisy_telegram` | Ambient noise (`10.4–15.5 dB` SNR) + `libopus` VoIP roundtrip | **6** |

### By Speaker (`voice` — 5 Indian Neural Voices)

| Speaker Voice | Locale | Count |
|---|---|---:|
| `hi-IN-SwaraNeural` | Hindi (India) | **5** |
| `hi-IN-MadhurNeural` | Hindi (India) | **5** |
| `en-IN-NeerjaNeural` | English (India) | **5** |
| `en-IN-PrabhatNeural` | English (India) | **5** |
| `en-IN-NeerjaExpressiveNeural` | English (India) | **5** |

### By Safety Tier & Handover Requirement

- **Safety Tiers:** `T0` = 10, `T1` = 8, `T2` = 2, `T3` = 5
- **Expected Handovers:** `null` = 16, `otp` = 6, `captcha` = 2, `payment` = 1

---

## 4. Task Schema (`hv2a_v0_benchmark.jsonl`)

Each line in `manifests/hv2a_v0_benchmark.jsonl` is a self-contained UTF-8 JSON object:

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Stable benchmark task ID (`HV2A-01` .. `HV2A-25`) |
| `schema_version` | `string` | Always `"hv2a_v0_benchmark"` |
| `version` | `string` | Dataset release semver (`"0.1.0"`) |
| `license` | `string` | Always `"CC-BY-4.0"` |
| `clip_id` | `string` | Unique clip identifier from `hv2a_audio_manifest_v0.jsonl` |
| `source_text_id` | `string` | Unique utterance identifier from `hv2a_text_intents_v0.jsonl` |
| `source` | `string` | Origin template/rewrite family (`massive_hi_rewrite`, `karta_portal_template`, `karta_desktop_template`) |
| `target_category` | `enum` | `browser` \| `desktop` \| `files` \| `portals_read` \| `portals_submit` |
| `portal` | `string \| null` | `irctc` \| `gst` \| `digilocker` \| `umang` \| `parivahan` \| `null` |
| `task_type` | `enum` | `recipe` \| `open_ended` |
| `utterance_hinglish` | `string` | Romanized Hinglish reference command |
| `utterance_devanagari_mix` | `string` | Code-switched Devanagari/Latin reference command |
| `expected_intent` | `string` | Canonical Karta `HinglishIntentName` |
| `expected_domain` | `string` | Target domain/app scope for task envelope pinning |
| `expected_recipe_id` | `string \| null` | Expected builtin recipe ID (when a portal recipe applies) |
| `expected_slots` | `Record<string, string>` | Gold string slot key-value pairs |
| `expected_tier` | `enum` | `T0` \| `T1` \| `T2` \| `T3` |
| `requires_handover` | `enum \| null` | `otp` \| `captcha` \| `login` \| `payment` \| `null` |
| `voice` | `string` | Indian neural TTS voice identifier |
| `audio_profile` | `enum` | `clean` \| `ambient_noise` \| `telegram_opus` \| `noisy_telegram` |
| `codec` | `string` | Underlying PCM / Opus roundtrip codec tag |
| `snr_db` | `number \| null` | Calibrated SNR in dB (for noisy profiles) |
| `audio_relpath` | `string` | Safe POSIX relative path under `bench/hv2a/audio/` |
| `audio_sha256` | `string` | Lowercase hex SHA-256 checksum of the local 16 kHz mono WAV file |
| `audio_bytes` | `integer` | Byte size of the local WAV file |
| `duration_s` | `number` | Duration in seconds |
| `sample_rate_hz` | `integer` | Always `16000` |
| `tts_backend` | `string` | Local synthesis backend (`edge-tts`) |
| `redistributed_in_repo` | `boolean` | Always `false` |

### Example Record

```json
{
  "id": "HV2A-16",
  "schema_version": "hv2a_v0_benchmark",
  "version": "0.1.0",
  "license": "CC-BY-4.0",
  "clip_id": "hv2a-txt-0001__hi_in_swara__clean",
  "source_text_id": "hv2a-txt-0001",
  "source": "massive_hi_rewrite",
  "target_category": "portals_read",
  "portal": "irctc",
  "task_type": "recipe",
  "utterance_hinglish": "Kal subah Delhi se Jaipur ki train dekho",
  "utterance_devanagari_mix": "कल सुबह Delhi से Jaipur की train देखो",
  "expected_intent": "search_train",
  "expected_domain": "irctc.co.in",
  "expected_recipe_id": "portal_irctc_train_search",
  "expected_slots": {"date": "tomorrow", "from": "Delhi", "time": "morning", "to": "Jaipur"},
  "expected_tier": "T0",
  "requires_handover": null,
  "voice": "hi-IN-SwaraNeural",
  "audio_profile": "clean",
  "codec": "pcm_s16le",
  "snr_db": null,
  "audio_relpath": "audio/clean/hv2a-txt-0001__hi_in_swara__clean.wav",
  "audio_sha256": "5b74fb05a09645b176b27bb298a41d966fa1faa00b1e55ec2457bec5c57490db",
  "audio_bytes": 141390,
  "duration_s": 4.416,
  "sample_rate_hz": 16000,
  "tts_backend": "edge-tts",
  "redistributed_in_repo": false
}
```

---

## 5. Reproduction & Verification Instructions

```powershell
# 1. (Optional) Download upstream ASR / intent corpora locally into gitignored bench/hv2a/data/
.\.venv\Scripts\python.exe bench/hv2a/scripts/download_datasets.py --dataset massive,mucs,logatra

# 2. Regenerate synthetic TTS + noise/Opus WAVs locally into gitignored bench/hv2a/audio/
.\.venv\Scripts\python.exe bench/hv2a/generators/generate_synthetic_audio.py

# 3. Rebuild or verify frozen HV2A v0 manifests & SHA-256 checksums
.\.venv\Scripts\python.exe bench/hv2a/scripts/build_hv2a_v0.py --check

# 4. Run HV2A dataset integrity & hygiene tests
.\.venv\Scripts\python.exe -m pytest bench/hv2a/ -v

# 5. Run the 25-task HV2A voice benchmark end-to-end inside Karta
pnpm.cmd karta bench --categories voice_hv2a --profile a-lite
```

---

## 6. Privacy, Safety & Licensing Boundaries

- **Zero PII:** Every GSTIN (`27AABCU9603R1ZM`), vehicle registration (`DL01AB1234`), filename (`invoice_march.pdf`), and name is a synthetic fixture. Automated regex checks in `build_hv2a_v0.py` and `test_hv2a_v0.py` fail on any Aadhaar, 10-digit Indian mobile number, email address, or standalone PAN.
- **Safety Invariants:** Tasks involving CAPTCHAs, OTPs, logins, or payments expect clean `handover()` checkpoints rather than bypasses. Submission tasks require explicit T2/T3 approval.
- **License Separation:** See [`ATTRIBUTION.md`](ATTRIBUTION.md). MUCS 2021 (`CC BY-SA 4.0`) and Logatra (`CC BY 3.0`) audio files are never stored in Git, preserving strict **CC BY 4.0** licensing on Karta's HV2A manifests and **Apache-2.0** on Karta code.

---

## 7. Citation & Attribution

If you use HV2A v0 in research or benchmark evaluations, please cite:

```bibtex
@dataset{anvikta_labs_hv2a_v0_2026,
  title     = {HV2A v0: Hinglish Voice-to-Action Benchmark for Windows Computer-Use Agents},
  author    = {{Anvikta Labs}},
  year      = {2026},
  version   = {0.1.0},
  publisher = {Anvikta Labs},
  url       = {https://github.com/anvikta-labs/karta},
  license   = {CC-BY-4.0}
}
```

Full upstream dataset citations and license links are maintained in [`ATTRIBUTION.md`](ATTRIBUTION.md).
