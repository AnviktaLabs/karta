import { isStrictLoopbackHostname, isStrictLoopbackUrl } from "@anvikta-labs/karta-shared";

export const BLOCKED_GATEWAY_HOSTS = new Set([
  "ai-gateway.vercel.sh",
  "gateway.ai.vercel.sh",
  "gateway.vercel.ai",
  "api.vercel.ai",
]);

export class GatewayBlockedError extends Error {
  readonly url: string;
  readonly hostname: string;

  constructor(url: string, hostname: string) {
    super(
      `Blocked request to Vercel AI Gateway host "${hostname}" (${url}). Karta only sends traffic directly to explicitly registered providers.`,
    );
    this.name = "GatewayBlockedError";
    this.url = url;
    this.hostname = hostname;
  }
}

export class ExternalNetworkBlockedError extends Error {
  readonly url: string;
  readonly hostname: string;
  readonly providerId: string;

  constructor(url: string, hostname: string, providerId: string) {
    super(
      `Blocked external network request to "${hostname}" (${url}) from local-only provider "${providerId}".`,
    );
    this.name = "ExternalNetworkBlockedError";
    this.url = url;
    this.hostname = hostname;
    this.providerId = providerId;
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  return isStrictLoopbackHostname(hostname);
}

export function isBlockedGatewayHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (BLOCKED_GATEWAY_HOSTS.has(lower)) {
    return true;
  }
  return lower.endsWith(".ai-gateway.vercel.sh") || lower.endsWith(".gateway.vercel.ai");
}

export function isLoopbackUrl(urlString: string): boolean {
  return isStrictLoopbackUrl(urlString);
}

export interface NetworkAuditEvent {
  providerId: string;
  url: string;
  hostname: string;
  isLoopback: boolean;
  timestamp: number;
}

export type FetchLike = typeof fetch;

export function createGuardedFetch(options: {
  providerId: string;
  loopbackOnly: boolean;
  baseFetch?: FetchLike;
  onRequest?: (event: NetworkAuditEvent) => void;
}): FetchLike {
  const underlyingFetch = options.baseFetch ?? globalThis.fetch;

  return (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ExternalNetworkBlockedError(rawUrl, parsed.hostname, options.providerId);
    }

    const hostname = parsed.hostname;
    if (isBlockedGatewayHostname(hostname)) {
      throw new GatewayBlockedError(rawUrl, hostname);
    }

    const loopback = isLoopbackHostname(hostname);
    if (options.loopbackOnly && !loopback) {
      throw new ExternalNetworkBlockedError(rawUrl, hostname, options.providerId);
    }

    options.onRequest?.({
      providerId: options.providerId,
      url: rawUrl,
      hostname,
      isLoopback: loopback,
      timestamp: Date.now(),
    });

    // Block HTTP 30x redirects so neither a local listener nor a remote server
    // can bounce requests past loopbackOnly or gateway host checks.
    return underlyingFetch(input, {
      ...init,
      redirect: "error",
    });
  }) as FetchLike;
}
