# Mock Portals (`bench/mock-portals/`)

Deterministic, offline loopback HTML/HTTP replicas of all 5 Indian citizen portals per `architecture-v6.1.md` §7.2:

1. **IRCTC** (`/portal/irctc`, `/portal/irctc/book`, `/portal/irctc/payment`)
2. **GST** (`/portal/gst`, `/portal/gst/gstr1`, `/portal/gst/gstr1/evc`, `/portal/gst/eway`, `/portal/gst/eway/receipt`)
3. **DigiLocker** (`/portal/digilocker`, `/portal/digilocker/pull`, `/portal/digilocker/pull/verify`, `/portal/digilocker/otp`)
4. **UMANG** (`/portal/umang`, `/portal/umang/epfo`, `/portal/umang/grievance`, `/portal/umang/grievance/verify`)
5. **Parivahan — Vahan / Sarathi / eChallan** (`/portal/parivahan`, `/portal/parivahan/vahan`, `/portal/parivahan/sarathi`, `/portal/parivahan/sarathi/apply`, `/portal/parivahan/sarathi/verify`, `/portal/parivahan/echallan`, `/portal/parivahan/echallan/pay`, `/api/parivahan/rtos`)

## Guarantees

- Pure Node `node:http` server bound strictly to `127.0.0.1` on an ephemeral free port (`port: 0` default).
- Zero external CDN/font/script/image requests (inline CSS, inline JS, inline SVG data-URI CAPTCHA placeholders).
- Benchmark state and field-level accuracy API:
  - In-process: `start()`, `stop()`, `resetState()`, `getState()`, `getSubmissionRecords(portal?)`, `computeFieldAccuracy()`.
  - HTTP: `GET /health`, `GET /api/bench/state`, `GET /api/bench/submissions`, `POST /api/bench/reset`.
- Every CAPTCHA, OTP, login, and payment handover checkpoint is cleanly detectable by Karta's `HandoverDetector` (`packages/drivers/src/handover-detector.ts`) and rejects automated POST bypasses with HTTP `403` + bypass telemetry recording.

## Non-Headline Live Smoke Track (`live-smoke.ts`)

`bench/mock-portals/live-smoke.ts` is strictly opt-in (`--live-smoke` or `{ optIn: true }`), read-only GET on public no-login pages only, explicitly refuses IRCTC (§7.2), stops with `reached_handover` on any CAPTCHA/OTP/login/payment signal, and is never executed during default Vitest or headline benchmark runs.
