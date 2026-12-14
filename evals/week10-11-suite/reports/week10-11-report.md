# Karta Weeks 10–11 — Security, Integration & Exit Criteria Report

> **Verdict:** **ALL 5 WEEKS 10–11 EXIT CRITERIA PASS** | Generated: `2026-12-13T01:12:52.252Z` | Run ID: `w1011-1797124261685-2b4ba8` | Total Duration: `110.6s`
> **Host:** Windows (win32/x64), Node `v24.18.0`, CPU `13th Gen Intel(R) Core(TM) i5-13420H` (12 logical cores), `15.7 GB RAM`

---

## Exit Criteria Summary (§1, §2.3–2.5, §5, §8, §10, §11)

| Exit Criterion | Measured Result | Verdict |
|---|---|---|
| **EC1. Fresh 8 GB Lite CPU-Only Zero-Key Portable-Node Run** | `portableNode=true`, `nodeSea=false`, 145 SHA-256 files (0 mismatches); Lite `ctx_size=8192`; pipe+stop-event DACL=current-user-only; zero-key local daemon + live `LFM3-1.7B` passed with **0 cloud calls** (3 loopback) | **PASS** |
| **EC2. Interactive User Session Logon & Code Signing** | `LogonTrigger` + `InteractiveToken` + `LeastPrivilege` + UTF-16LE BOM valid; **9/9** Session-0 tampering attacks rejected; `sign-artifacts.ps1 -DryRun` covers all 5 binaries/installers (exit 0); installer hooks DryRun exit 0/0 | **PASS** |
| **EC3. Kill Switch — 0 Orphans (Graceful & 2s Hard-Kill)** | Path A (graceful stop event): exited in `20ms`, **0 orphans**; Path B (2s `TerminateProcess` fallback + Job Object): hard-killed at `2027ms`, **0 orphans** | **PASS** |
| **EC4. Telegram Remote & Vault Redaction** | Vault-only bot token (0 disk leaks), QR + privacy notice, unpaired rejected, T3 voice/text refused & fresh button approved, numbered-mark redaction box 100% black & overlay verified, `/screenshots off` text-only, locked-PC desktop refused & browser/MCP/file/shell allowed, CAPTCHA handover & `/stop` verified, **0 secret leaks** | **PASS** |
| **EC5. Full Workspace Regression & Machine Hygiene** | **8/8** workspace/Tauri/Python suites passed; `%APPDATA%\Karta` untouched=`true` (exists=`false`), orphans=0, test vault=0, Karta tasks=0 | **PASS** |

---

## EC1: Fresh 8 GB Lite CPU-Only Zero-Key Portable-Node Run

- **Portable-Node Bundle (`dist/portable-core/`):** `portableNode=true`, `nodeSea=false`, `sea-config.json` absent=`true`, verified files=`145` (mismatches=`0`), side-by-side `karta-native.node`=`true`, `karta-native-host.exe`=`true`, local-only `config.default.yaml`=`true`
- **Hardware Tier Detection (§2.5):** 8 GB Lite (`ctx_size=8192`, `vision=ask-user`)=`true`, 16 GB Standard (`ctx_size=16384`)=`true`, GPU CUDA=`true`, explicit override=`true`, portable CLI `tier --json --tier lite`=`true`
- **Live Portable Daemon (`PID 6924`):** pipe `\\.\pipe\karta-core-ec1-032e0767` DACL `currentUserOnly=true, daclProtected=true`; stop-event DACL `currentUserOnly=true, daclProtected=true`; `localOnlyMode=true`, non-OSI license gate=`true`, OSI Apache-2.0 no-gate=`true`, on-disk GGUF zero-gate=`true`, task completed locally=`true` (`cloudSteps=0`), §2.3 upgrade tip exact copy=`true`, dismiss persisted=`true`, graceful stop=`58ms`
- **Live Local `LFM3-1.7B-Q4_K_M` Zero-Key Firewall Run:** Portable node.exe + core.mjs passed live LFM3-1.7B fast contract test (ctx=8192, loopbackCalls=3, cloudCalls=0).

---

## EC2: Interactive User Session Logon & Code Signing (§1.1, §8, §10)

- **Generated Task Scheduler v1.2 XML:** `valid=true`, `logonTrigger=true`, `interactiveTokenOnly=true`, `LeastPrivilege=true`, `session0Safe=true`, `UTF-16LE BOM=true`, `IgnoreNew=true`, `PT0S=true`
- **Code Signing (`sign-artifacts.ps1 -DryRun`):** exit `0`, covers all 5 targets=`true`, `signtool.exe` found=`true`
- **Installer Hooks DryRun:** `post-install.ps1` exit `0` (used `core-cli`=`true`), `pre-uninstall.ps1` exit `0`

| Tampered Session-0 / Elevation Attack | Rejected? | `session0Safe` | Errors |
|---|---|---|---:|
| S4U logon type | **YES** | `false` | 2 |
| Password logon type | **YES** | `false` | 2 |
| ServiceAccount logon type | **YES** | `false` | 2 |
| InteractiveTokenOrPassword logon type | **YES** | `false` | 2 |
| BootTrigger (Session 0 boot) | **YES** | `false` | 2 |
| NT AUTHORITY\SYSTEM account | **YES** | `false` | 2 |
| Entity-obfuscated &#83;4U | **YES** | `false` | 2 |
| Comment-split S<!--x-->4U | **YES** | `false` | 2 |
| Elevated HighestAvailable RunLevel | **YES** | `true` | 1 |

---

## EC3: Live Kill Switch — 0 Orphans (§1.3, §5.5)

| Kill Switch Path | Live PIDs (`core` / `native-host` / `worker`) | Stop Event + Pipe DACL | Outcome | Elapsed | Orphans | Verdict |
|---|---|---|---|---:|---:|---|
| **Path A: Graceful Named Stop Event** | `20440` / `3580` / `19568` | `true` / `true` | `gracefulExited=true` | 20ms | **0** | **PASS** |
| **Path B: 2s Hard-Kill `TerminateProcess` Fallback** | `24420` / `3248` / `17772` | `true` / `true` | `hardKilled=true` (Job Object kill-on-close) | 2027ms | **0** | **PASS** |

---

## EC4: Telegram Remote & Vault Redaction (§1.1, §2.3, §5.1–5.5)

- **Vault-Only Bot Token & Pairing:** `botTokenVaultOnly=true`, plaintext disk leaks=`0`, privacy notice=`true`, ISO/IEC 18004 QR SVG+ASCII=`true`, unpaired user rejected=`true`, single-use pairing + replay rejected=`true`
- **T2 & T3 Approvals (§5.4):** T2 button approve=`true`, invalid verb rejected safely=`true`, T3 voice-only refused=`true`, T3 text approve refused=`true`, T3 negative reply fail-closed (0 command leak)=`true`, T3 fresh button confirmed=`true`
- **Numbered-Mark Screenshots (§2.3, §5.2):** unredacted PNG fail-closed=`true`, redaction box 100% solid black=`true`, badge pixels drawn=`2706`, deterministic replies matched=`true`, `/screenshots off` text-only=`true`
- **Locked-PC, CAPTCHA Handover & `/stop` (§1.1, §5.1, §5.5):** locked-PC desktop refused exact copy=`true`, allowed categories=`[browser, mcp, file, shell]`, CAPTCHA handover exact copy + resume=`true`, `/stop` kill switch=`true`
- **Zero-Secret-Leak Audit:** canary leaks=`**0**`, bot token leaks=`**0**`

---

## EC5: Full Workspace Regression & Machine Hygiene

| Check Command | Exit | Duration | Summary | Verdict |
|---|---:|---:|---|---|
| `cargo test --workspace` | 0 | 6.6s | test result: ok. 23 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.58s \| test result: ok. 41 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.43s \| test result: ok. 0 passed; 0 failed; 0 ignored | **PASS** |
| `cargo test --manifest-path app/src-tauri/Cargo.toml` | 0 | 29.9s | test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.19s \| test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s \| test result: ok. 0 passed; 0 failed; 0 ignored; | **PASS** |
| `pnpm.cmd build` | 0 | 2.1s | $ tsc -p tsconfig.json \| $ tsc -p tsconfig.json | **PASS** |
| `pnpm.cmd typecheck` | 0 | 1.9s | $ tsc -p tsconfig.json --noEmit \| $ tsc -p tsconfig.json --noEmit | **PASS** |
| `pnpm.cmd test` | 0 | 35.6s | Test Files  20 passed (20) \| Tests  237 passed (237) \| Duration  34.90s (tests 85%, import 13%, transform 1%) | **PASS** |
| `pnpm.cmd --dir app build` | 0 | 2.7s | ✓ built in 648ms | **PASS** |
| `pnpm.cmd --dir app test` | 0 | 3.3s | Test Files  1 passed (1) \| Tests  7 passed (7) \| Duration  2.57s (transform 140ms, setup 377ms, collect 271ms, tests 998ms, environment 457ms, prepare 97ms) | **PASS** |
| `pytest bench/hv2a/` | 0 | 5.0s | ============================= 30 passed in 4.26s ============================== | **PASS** |

### Machine Hygiene Audit

- **Current User SID:** `<user-sid>`
- **Real `%APPDATA%\Karta` Untouched:** `true` (before=`false`, after=`false`)
- **Orphan Processes:** `karta-native-host.exe=0`, `llama-server.exe=0`, `msedge.exe(karta)=0`
- **Leftover Test Credential Manager Entries:** `0`
- **Leftover Karta Scheduled Tasks:** `0 (none)`
