#!/usr/bin/env node
/**
 * Standalone Stdio MCP JSON-RPC 2.0 Server for Official NIC GST e-Invoice Sandbox
 * (`gst-sandbox`, https://einv-apisandbox.nic.in — Architecture §7.2).
 *
 * Defaults to the faithful NIC e-Invoice API v1.03 offline simulator (`offline_simulator`).
 * Pass `--live` to enable live sandbox HTTP calls when domain-bound Vault credentials
 * (`gst_sandbox_client_id`, `gst_sandbox_client_secret`, `gst_sandbox_gstin`) are stored
 * for `einv-apisandbox.nic.in` via `karta vault set`.
 */
import {
  NativeVault,
  createGstSandboxMcpServer,
  isNativeAddonAvailable,
  serveMcpOverStdio,
} from "../../packages/drivers/dist/index.js";

const argv = process.argv.slice(2);
const allowLiveNetwork = argv.includes("--live");
const nsIdx = argv.indexOf("--vault-namespace");
const vaultNamespace =
  nsIdx >= 0 && typeof argv[nsIdx + 1] === "string" ? argv[nsIdx + 1] : undefined;

const vaultResolver =
  allowLiveNetwork && isNativeAddonAvailable()
    ? new NativeVault(vaultNamespace ? { namespace: vaultNamespace } : undefined)
    : undefined;

const server = createGstSandboxMcpServer({
  allowLiveNetwork,
  vaultResolver,
});

const onSignal = () => {
  process.exit(0);
};
process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);

await serveMcpOverStdio(server, {
  onError: (err) => {
    process.stderr.write(`[gst-sandbox-mcp] error: ${err.message}\n`);
  },
});
