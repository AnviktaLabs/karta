#!/usr/bin/env node
/**
 * Standalone Stdio MCP JSON-RPC 2.0 Server for Official API Setu Sandbox
 * (`api-setu-sandbox`, https://sandbox.api-setu.in — Architecture §7.2).
 *
 * Defaults to the faithful API Setu OpenAPI v3 offline simulator (`offline_simulator`).
 * Pass `--live` to enable live sandbox HTTP calls when domain-bound Vault credentials
 * (`apisetu_client_id`, `apisetu_api_key`) are stored for `sandbox.api-setu.in`
 * via `karta vault set`.
 */
import {
  NativeVault,
  createApiSetuSandboxMcpServer,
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

const server = createApiSetuSandboxMcpServer({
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
    process.stderr.write(`[apisetu-sandbox-mcp] error: ${err.message}\n`);
  },
});
