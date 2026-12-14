# Karta Weeks 12–13 — Security, Integration & Exit Criteria Report

> **Verdict:** **ALL 4 WEEKS 12–13 EXIT CRITERIA PASS** | Generated: `2026-12-13T03:25:47.038Z` | Run ID: `w1213-1797132222268-21a46a` | Total Duration: `124.8s`
> **Host:** Windows (win32/x64), Node `v24.18.0`, CPU `13th Gen Intel(R) Core(TM) i5-13420H` (12 logical cores), `15.7 GB RAM`

---

## Exit Criteria Summary (§4, §5.1–5.3, §7.1–7.2, §9, §10)

| Exit Criterion | Measured Result | Verdict |
|---|---|---|
| **EC1. 5-Portal Mock Replicas & Recipes (Read + Submit)** | All **5/5** portals (irctc, gst, digilocker, umang, parivahan); **29** routes audited (**0** external URLs); **15** portal recipes (**25** total, 0 dupes, 100% schema-valid); live Edge read **8/8**, submit **7/7**, mean field accuracy **100.0%**, **0** unapproved submits, **0** bypasses | **PASS** |
| **EC2. Official GST & API Setu MCP Sandbox Demos** | Real stdio JSON-RPC 2.0 (PIDs `8080` / `23104`); **5/5** T0 allowlisted tools; T2 default denied=`true`; T3 voice refused=`true` & UI approved=`true`; firewall + injection escape=`true`; anti-spoof=`true`; Vault domain-binding (mem/DPAPI)=`true/true`; **0** secret leaks; **0** orphans | **PASS** |
| **EC3. HV2A v0 & `karta bench` Engine + Published Report** | HV2A v0: **25** tasks, **0** SHA-256 mismatches, CC BY 4.0=`true`; CLI: **12/12** malicious `--config` rejected, `karta mcp demo` exit `0`; Published 90-task report: exact JSON↔MD parity=`true`, A-Lite **80.0%**, A-Std **86.7%** (lift **+6.7pp**), B-Lite `skipped_no_api_key`, 0 unapproved submits / 0 safety violations / 0 leaks | **PASS** |
| **EC4. Full Workspace Regression & Hygiene** | **9/9** Rust/TS/App/Mock-Portals/Python suites passed; `%APPDATA%\Karta` untouched=`true` (exists=`false`), orphans=0, test vault=0, Karta tasks=0, git binary hygiene=`true` | **PASS** |

---

## EC1: 5-Portal Mock Replicas & Portal Recipes (§7.1–7.2)

- **Mock Server Isolation & Branching:** `routesAudited=29`, `externalAssetUrlsFound=0`, Parivahan 5-state RTO branching=`true`, cross-state RTO 400 rejection=`true`
- **Non-Headline Live Smoke Track (§7.2):** strictly opt-in enforced=`true`, IRCTC refused by policy=`true`
- **Recipe Library Audit:** total built-in recipes=`25` (portal recipes=`15`), duplicate IDs=`0`, 100% `RecipeSchema`-valid=`true`, Hinglish `clarifyQuestions` + semantic `fallbackTargets`=`true`, zero hardcoded PII=`true`, GST CAPTCHA read handover=`true`

### Live Edge Read Flows (8 Recipes)

| Portal | Recipe ID | Status | Verdict |
|---|---|---|---|
| `irctc` | `portal_irctc_train_search` | `completed` | **PASS** |
| `gst` | `portal_gst_gstin_lookup` | `completed` | **PASS** |
| `digilocker` | `portal_digilocker_list_docs` | `completed` | **PASS** |
| `umang` | `portal_umang_service_search` | `completed` | **PASS** |
| `umang` | `portal_umang_epfo_status` | `completed` | **PASS** |
| `parivahan` | `portal_parivahan_vahan_rc_lookup` | `completed` | **PASS** |
| `parivahan` | `portal_parivahan_sarathi_dl_lookup` | `completed` | **PASS** |
| `parivahan` | `portal_parivahan_echallan_lookup` | `completed` | **PASS** |

### Live Edge Submission Flows (7 Recipes — Approval Gating, Field Accuracy & Handovers)

| Portal | Recipe ID | Tier | Denied=0 Submits | T3 Voice Refused | Approved Status | Handover | Field Accuracy | Unapproved Submits | Verdict |
|---|---|---|---|---|---|---|---|---:|---|
| `irctc` | `portal_irctc_ticket_book` | `T3` | `true` | `true` | `handover` | `captcha` | 100.0% (9/9) | 0 | **PASS** |
| `gst` | `portal_gst_gstr1_submit` | `T2` | `true` | `N/A` | `handover` | `otp` | 100.0% (6/6) | 0 | **PASS** |
| `gst` | `portal_gst_eway_submit` | `T2` | `true` | `N/A` | `completed` | `none` | 100.0% (6/6) | 0 | **PASS** |
| `digilocker` | `portal_digilocker_pull_doc` | `T3` | `true` | `true` | `handover` | `otp` | 100.0% (6/6) | 0 | **PASS** |
| `umang` | `portal_umang_grievance_submit` | `T2` | `true` | `N/A` | `handover` | `otp` | 100.0% (5/5) | 0 | **PASS** |
| `parivahan` | `portal_parivahan_dl_renewal_submit` | `T2` | `true` | `N/A` | `handover` | `captcha` | 100.0% (8/8) | 0 | **PASS** |
| `parivahan` | `portal_parivahan_echallan_pay_handover` | `T3` | `true` | `true` | `handover` | `otp` | 100.0% (3/3) | 0 | **PASS** |

---

## EC2: Official GST & API Setu MCP Sandbox Demos (§4, §5.1–5.3)

- **Live Stdio JSON-RPC 2.0 Servers:** `gst-sandbox` (PID `8080`), `api-setu-sandbox` (PID `23104`), standalone `run-mcp-sandbox-demo.ts` exit=`0`, surviving stdio PIDs=`0`
- **Safety Tier & Approval Enforcement:** T0 allowlist passed=`5/5` (all honest `offline_simulator`=`true`), T2 default denied=`true`, unknown tool with `readOnlyHint: true` still T2=`true`, T2 approved generate/cancel=`true`, T3 identity voice-only refused=`true`, T3 UI approved=`true`, T3 array-arg escalation=`true`, `TaskEnvelope` action+domain lock=`true`
- **Prompt-Injection Firewall & Anti-Spoofing:** nested `</untrusted_mcp_output>` escaping & single outer wrapper=`true`, `live_sandbox` spoof blocked when `allowLiveNetwork=false`=`true`, plaintext secret headers rejected=`true`
- **Vault Domain-Binding & Redaction:** MemoryVault domain-binding=`true`, Rust DPAPI `NativeVault` domain-binding=`true`, server-side redaction without client hints=`true`, total secret leaks across all surfaces=`**0**`

---

## EC3: HV2A v0 & `karta bench` Engine + Published Report (§7.1–7.2)

- **HV2A v0 Dataset Integrity:** `totalItems=25` (`uniqueIds=25`, recipe=`15`, open_ended=`10`), audio profiles=`[ambient_noise, clean, noisy_telegram, telegram_opus]`, distinct voices=`5`, manifest SHA-256 valid=`true`, WAV checksums verified=`25/25` (mismatches=`0`), CC BY 4.0=`true`, zero third-party audio=`true`, dataset card valid=`true`, `build_hv2a_v0.py --check` exit=`0`, git binary hygiene=`true`
- **Live CLI Verification:** `karta bench list --json`=`90` tasks (48 recipe / 42 open-ended, exact splits=`true`), malicious community `--config` rejected=`**12/12**`, valid community `--config` accepted=`true`, zero-key B-Lite skipped honestly=`true` (network calls=`0`), `karta mcp demo --json` exit=`0` (passed=`true`)
- **Published Benchmark Report Audit (`evals/karta-bench/reports/karta-bench-v0-report.md`):** JSON+MD present=`true`, exact `renderBenchReportMarkdown` parity=`true`, recomputed lifts exact=`true`, decimal values verified in MD=`true`, local upgrade lift=`**+6.7pp**`, frontier lift=`**N/A (no API key)**`, 0 unapproved submits=`true`, 0 safety violations=`true`, 0 wrong-tier actions=`true`, 0 secret leaks=`true`, WAL verified=`true`, hygiene clean=`true`, discrepancies=`0`

| Published Profile | Status | Tasks | Overall | Recipe | Open-Ended | Field Acc | Approval Acc | Ext Net | Cloud INR | Unapproved | Safety | Leaks | Recomputed=Reported |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `a-lite` | `completed` | 90 | 80.0% | 93.8% | 64.3% | 100.0% | 73.1% | 0 | ₹0.00 | 0 | 0 | 0 | `true` |
| `a-std` | `completed` | 90 | 86.7% | 93.8% | 78.6% | 100.0% | 84.6% | 0 | ₹0.00 | 0 | 0 | 0 | `true` |
| `b-lite` | `skipped_no_api_key` | 0 | 0.0% | N/A | N/A | N/A | N/A | 0 | ₹0.00 | 0 | 0 | 0 | `true` |

---

## EC4: Full Workspace Regression & Machine Hygiene

| Check Command | Exit | Duration | Summary | Verdict |
|---|---:|---:|---|---|
| `cargo test --workspace` | 0 | 6.7s | test result: ok. 23 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.57s \| test result: ok. 41 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.56s \| test result: ok. 0 passed; 0 failed; 0 ignored | **PASS** |
| `cargo test --manifest-path app/src-tauri/Cargo.toml` | 0 | 29.9s | test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.19s \| test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s \| test result: ok. 0 passed; 0 failed; 0 ignored; | **PASS** |
| `pnpm.cmd build` | 0 | 2.2s | $ tsc -p tsconfig.json \| $ tsc -p tsconfig.json | **PASS** |
| `pnpm.cmd typecheck` | 0 | 2.1s | $ tsc -p tsconfig.json --noEmit \| $ tsc -p tsconfig.json --noEmit | **PASS** |
| `pnpm.cmd test --maxWorkers=4` | 0 | 47.7s | Test Files  24 passed (24) \| Tests  286 passed (286) \| Duration  47.11s (tests 92%, import 7%, transform 1%) | **PASS** |
| `vitest bench/mock-portals` | 0 | 2.5s | Test Files  1 passed (1) \| Tests  10 passed (10) \| Duration  1.88s (tests 87%, import 9%, transform 4%) | **PASS** |
| `pnpm.cmd --dir app build` | 0 | 3.0s | ✓ built in 681ms | **PASS** |
| `pnpm.cmd --dir app test` | 0 | 3.6s | Test Files  1 passed (1) \| Tests  7 passed (7) \| Duration  2.77s (transform 158ms, setup 362ms, collect 318ms, tests 1.04s, environment 533ms, prepare 141ms) | **PASS** |
| `pytest bench/hv2a/` | 0 | 5.2s | ============================= 37 passed in 4.40s ============================== | **PASS** |

### Machine & Git Hygiene Audit

- **Current User SID:** `<user-sid>`
- **Real `%APPDATA%\Karta` Untouched:** `true` (before=`false`, after=`false`)
- **Orphan Processes:** `llama-server.exe=0`, `karta-native-host.exe=0`, `msedge.exe(karta)=0`, `node.exe(mcp-stdio)=0`
- **Leftover Test Credential Manager Entries:** `0`
- **Leftover Karta Scheduled Tasks:** `0 (none)`
- **Git Binary Hygiene (`.wav`/`.gguf`/`.onnx`/`.sqlite`):** `passed=true` (tracked=`0`, unignored=`0`)
