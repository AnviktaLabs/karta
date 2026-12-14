# Karta Official GST & API Setu MCP Sandbox Demos

This directory contains runnable **stdio MCP (JSON-RPC 2.0)** servers and an end-to-end demo client for the two official Indian government API sandboxes referenced in Karta Architecture v6.1 (§4, §5.2–5.3, §7.2):

| Sandbox Server ID | Official Sandbox Endpoint | Target Domain (Vault Binding) | Tools |
|---|---|---|---|
| `gst-sandbox` | `https://einv-apisandbox.nic.in` (NIC e-Invoice API v1.03) | `einv-apisandbox.nic.in` | `gst_lookup_gstin` (**T0**), `gst_get_irn_status` (**T0**), `gst_generate_irn` (**T2**), `gst_cancel_irn` (**T2**) |
| `api-setu-sandbox` | `https://sandbox.api-setu.in` (API Setu OpenAPI v3) | `sandbox.api-setu.in` | `apisetu_list_issuers` (**T0**), `apisetu_verify_dl` (**T0**), `apisetu_verify_rc` (**T0**), `apisetu_pull_certificate` (**T3**) |

---

## 1. Quick Start (Offline Simulator Mode — Zero Credentials Required)

First ensure `@anvikta-labs/karta-shared` and `@anvikta-labs/karta-drivers` are built:

```powershell
pnpm.cmd --filter @anvikta-labs/karta-shared --filter @anvikta-labs/karta-drivers build
```

Run the full end-to-end stdio MCP demo against both standalone sandbox servers:

```powershell
npx tsx examples/mcp-sandboxes/run-mcp-sandbox-demo.ts
```

What the demo verifies live:
1. Spawns both real standalone stdio MCP JSON-RPC 2.0 servers (`gst-sandbox-server.mjs` and `apisetu-sandbox-server.mjs`) with Windows Job Object tracking.
2. Completes `initialize` → `notifications/initialized` → `tools/list` on both servers.
3. Executes all 5 explicitly allowlisted **T0** lookup tools automatically (`sandboxMode: "offline_simulator"`).
4. Enforces **T2** approval gating on `gst_generate_irn` (denied approval = blocked; UI approval = generates a SHA-256 IRN).
5. Enforces **T3** identity confirmation on `apisetu_pull_certificate` (voice-only `voice_ptt` approval is rejected per §5.4; UI/Telegram approval succeeds).
6. Enforces Vault domain-binding (`einv-apisandbox.nic.in` vs `sandbox.api-setu.in` vs `evil.example.com`).
7. Enforces secret redaction (`0` canary leaks) and `<untrusted_mcp_output>` tag escaping against prompt-injection payloads.
8. Shuts down all child processes cleanly (`0` orphan processes).

You can also launch either standalone stdio MCP server directly:

```powershell
node examples/mcp-sandboxes/gst-sandbox-server.mjs
node examples/mcp-sandboxes/apisetu-sandbox-server.mjs
```

---

## 2. Plugging In Official NIC GST & API Setu Sandbox Credentials (Live Sandbox Mode)

Karta **never** accepts plaintext API keys or secrets in MCP server config files or CLI flags (§5.2). All live sandbox credentials must be stored in Karta's DPAPI + Windows Credential Manager vault with strict domain bindings:

### NIC GST e-Invoice Sandbox (`https://einv-apisandbox.nic.in`)

Register for NIC sandbox API access at the NIC e-Invoice Sandbox portal, then store each credential bound strictly to `einv-apisandbox.nic.in` (each command prompts with masked input or accepts `--value-stdin`):

```powershell
karta vault set gst_sandbox_client_id --allow einv-apisandbox.nic.in
karta vault set gst_sandbox_client_secret --allow einv-apisandbox.nic.in
karta vault set gst_sandbox_gstin --allow einv-apisandbox.nic.in
```

Start the GST MCP server with `--live`:

```powershell
node examples/mcp-sandboxes/gst-sandbox-server.mjs --live
```

### API Setu Sandbox (`https://sandbox.api-setu.in`)

Register for an API Setu partner sandbox account, then store each credential bound strictly to `sandbox.api-setu.in`:

```powershell
karta vault set apisetu_client_id --allow sandbox.api-setu.in
karta vault set apisetu_api_key --allow sandbox.api-setu.in
```

Start the API Setu MCP server with `--live`:

```powershell
node examples/mcp-sandboxes/apisetu-sandbox-server.mjs --live
```

### Honest Mode Labeling

- Responses are labeled `sandboxMode: "live_sandbox"` **only** when `--live` (`allowLiveNetwork: true`) is enabled **and** all required Vault credentials resolve cleanly against the exact sandbox domain (`einv-apisandbox.nic.in` or `sandbox.api-setu.in`).
- Whenever credentials are unset or `--live` is omitted, servers run the faithful offline schema simulator and explicitly label every response `sandboxMode: "offline_simulator"` (`simulated: true`) — live sandbox responses are never spoofed.

---

## 3. Enforced Security Invariants (§5.2 & §5.3)

- **Default T2 Policy:** Every unknown or non-allowlisted MCP tool defaults to `T2` even if the remote MCP server reports `readOnlyHint: true`. Only exact `server:tool` matches on `DEFAULT_READ_ONLY_MCP_ALLOWLIST` run as `T0`.
- **T3 Financial / Identity Escalation:** DigiLocker certificate pulls (`apisetu_pull_certificate`) and any Aadhaar/PAN/payment tool escalate to `T3` and reject voice-only approvals (§5.4).
- **Untrusted-Content Firewall:** Every MCP tool output is redacted for active Vault secrets and wrapped in `<untrusted_mcp_output server="..." tool="...">...</untrusted_mcp_output>` with nested closing tags escaped.
- **Process Cleanup:** Spawned stdio MCP server child processes are attached to a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and cleanly terminated on `driver.close()`.
