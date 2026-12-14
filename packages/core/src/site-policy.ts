import type {
  BrowserObservation,
  DomElement,
  HandoverReason,
  KartaAction,
  SafetyTier,
  SiteDriverHints,
  SiteDriverHintsResolver,
} from "@anvikta-labs/karta-shared";
import { IRCTC_SITE_POLICY } from "./site-policies/irctc.js";

// ============================================================================
// Site-Specific Policy Architecture (Extensible Per-Domain Policy & Hints)
// ============================================================================

export interface ParsedSiteUrl {
  url: string;
  hostname: string;
  pathname: string;
}

export interface SiteActionClassificationContext {
  action: KartaAction;
  observation?: BrowserObservation;
  targetElement?: DomElement;
  url: string;
  hostname: string;
  pathname: string;
}

export interface SitePolicyActionClassification {
  /**
   * Site-classified safety tier for this action.
   * Universal PolicyEngine invariants (CAPTCHA, OTP, T3 financial/identity,
   * password/vault fields, hard booking/payment targets, domain lock, and
   * explicit tierOverride) STILL apply and can NEVER be downgraded by a SitePolicy.
   */
  tier: SafetyTier;
  /** Short machine-readable reason for audit/debug visibility. */
  reason: string;
  /**
   * Optional handover boundary signal (e.g., site-specific payment checkout route
   * or login trigger). Forces deterministic handover pause in `evaluatePolicy`.
   */
  handoverReason?: HandoverReason;
}

export interface SitePlannerHints {
  /** Concise site-specific guidance injected ONLY when active URL matches this site. */
  guidance?: string;
  /** Optional dynamic page-aware guidance generator (e.g., search page vs results page). */
  getGuidance?: (observation: BrowserObservation, command: string) => string | undefined;
  /**
   * Optional cloud-planner observation budget overrides (`0` = unlimited for cloud models;
   * local 1.7B always stays within strict ctx budget).
   */
  cloudMaxElements?: number;
  cloudMaxTextChars?: number;
  cloudMaxPromptTokens?: number;
}

export interface SitePolicy {
  /** Stable unique identifier, e.g. `"irctc"`. */
  readonly id: string;
  /** Human-readable site name, e.g. `"IRCTC Rail Connect"`. */
  readonly name: string;
  /**
   * Exact hostnames or safe wildcard patterns (`"irctc.co.in"`, `"*.irctc.co.in"`).
   * Matched strictly against the parsed URL hostname (never substring match).
   */
  readonly domains: readonly string[];
  /**
   * Optional same-site canonical domain patterns used ONLY when the executor derives
   * `allowedDomains` automatically from a matching `startUrl` (and the caller did not
   * explicitly pass `allowedDomains`). Keeps redirects like `irctc.co.in` <-> `www.irctc.co.in`
   * inside the envelope without allowing any unrelated external domain.
   */
  readonly canonicalEnvelopeDomains?: readonly string[];
  /**
   * Optional sanitizer for known broken site-specific DOM attributes before classification
   * (e.g., stripping an Angular SafeValue XSS-wrapper string injected into a modal button's
   * aria-label). Only applied on matching domains; anti-CAPTCHA/OTP checks always inspect
   * the raw target element as well.
   */
  normalizeTargetElement?: (
    element: DomElement,
    url: string,
    pathname: string,
  ) => DomElement;
  /**
   * Optional route- and element-aware action classifier.
   * Return `undefined` to fall back to universal `PolicyEngine` classification.
   */
  classifyAction?: (
    context: SiteActionClassificationContext,
  ) => SitePolicyActionClassification | undefined;
  /**
   * Optional JSON-serializable driver hints (observer pruning, handover scoping, widget timings)
   * evaluated dynamically for the live URL & pathname.
   */
  getDriverHints?: (url: string, pathname: string) => SiteDriverHints | undefined;
  /** Optional site-specific planner hints injected ONLY when on a matching URL. */
  planner?: SitePlannerHints;
}

const HTTP_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * Validates and normalizes a site-policy domain pattern (`exact.host` or `*.domain.tld`).
 * Rejects empty strings, broad wildcards (`*`, `*.com`), slashes, and whitespace.
 */
export function normalizeSiteDomainPattern(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!cleaned) {
    throw new Error("SitePolicy domain pattern cannot be empty.");
  }
  if (cleaned === "*" || cleaned === "*.*" || cleaned.includes("/") || /\s/.test(cleaned)) {
    throw new Error(`Unsafe or malformed SitePolicy domain pattern "${raw}".`);
  }
  if (cleaned.startsWith("*.")) {
    const base = cleaned.slice(2);
    if (!base || !base.includes(".") || base.startsWith(".") || base.includes("*")) {
      throw new Error(
        `Unsafe SitePolicy wildcard domain "${raw}". Wildcards must specify at least two labels (e.g. "*.irctc.co.in").`,
      );
    }
    return `*.${base}`;
  }
  if (cleaned.includes("*")) {
    throw new Error(
      `Unsupported wildcard position in SitePolicy domain "${raw}". Use exact host or "*.domain.tld".`,
    );
  }
  return cleaned.replace(/^\[|\]$/g, "");
}

/**
 * Safely parses an `http:` or `https:` URL into normalized `{ url, hostname, pathname }`.
 * Returns `undefined` for non-HTTP(S) schemes (`javascript:`, `about:blank`, `file:`, etc.) or malformed input.
 */
export function parseSiteUrl(rawUrl: string | undefined): ParsedSiteUrl | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (!HTTP_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return undefined;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!hostname) return undefined;
    return {
      url: parsed.href,
      hostname,
      pathname: parsed.pathname || "/",
    };
  } catch {
    return undefined;
  }
}

/**
 * Strictly matches a normalized hostname against a normalized site domain pattern.
 * `"*.irctc.co.in"` matches `"irctc.co.in"` and `"www.irctc.co.in"`, NEVER `"evil-irctc.co.in"`.
 */
export function matchesSiteDomainPattern(hostname: string, normalizedPattern: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return false;
  if (normalizedPattern.startsWith("*.")) {
    const base = normalizedPattern.slice(2);
    return host === base || host.endsWith(`.${base}`);
  }
  return host === normalizedPattern;
}

interface RegisteredSitePolicyEntry {
  policy: SitePolicy;
  normalizedDomains: readonly string[];
}

/**
 * Deterministic registry mapping active URLs/domains to registered `SitePolicy` definitions.
 * Specificity precedence: exact host match > longer wildcard base > registration order.
 */
export class SitePolicyRegistry {
  private readonly entries = new Map<string, RegisteredSitePolicyEntry>();

  constructor(policies: readonly SitePolicy[] = []) {
    for (const policy of policies) {
      this.register(policy);
    }
  }

  register(policy: SitePolicy): void {
    const id = policy.id.trim();
    if (!id) {
      throw new Error("SitePolicy.id must be a non-empty string.");
    }
    if (!policy.domains || policy.domains.length === 0) {
      throw new Error(`SitePolicy "${id}" must declare at least one domain pattern.`);
    }
    const normalizedDomains = Array.from(
      new Set(policy.domains.map(normalizeSiteDomainPattern)),
    );
    if (policy.canonicalEnvelopeDomains) {
      for (const d of policy.canonicalEnvelopeDomains) {
        normalizeSiteDomainPattern(d);
      }
    }
    this.entries.set(id, { policy, normalizedDomains });
  }

  unregister(siteId: string): boolean {
    return this.entries.delete(siteId);
  }

  getById(siteId: string): SitePolicy | undefined {
    return this.entries.get(siteId)?.policy;
  }

  list(): readonly SitePolicy[] {
    return Array.from(this.entries.values(), (entry) => entry.policy);
  }

  matchHostname(hostname: string | undefined): SitePolicy | undefined {
    const host = hostname?.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!host) return undefined;

    let bestPolicy: SitePolicy | undefined;
    let bestScore = -1;

    for (const entry of this.entries.values()) {
      for (const pattern of entry.normalizedDomains) {
        if (!matchesSiteDomainPattern(host, pattern)) continue;
        const score = pattern.startsWith("*.") ? pattern.slice(2).length : 10_000 + pattern.length;
        if (score > bestScore) {
          bestScore = score;
          bestPolicy = entry.policy;
        }
      }
    }

    return bestPolicy;
  }

  matchUrl(rawUrl: string | undefined): SitePolicy | undefined {
    const parsed = parseSiteUrl(rawUrl);
    if (!parsed) return undefined;
    return this.matchHostname(parsed.hostname);
  }

  getDriverHints(rawUrl: string | undefined): SiteDriverHints | undefined {
    const parsed = parseSiteUrl(rawUrl);
    if (!parsed) return undefined;
    const policy = this.matchHostname(parsed.hostname);
    return policy?.getDriverHints?.(parsed.url, parsed.pathname);
  }

  getPlannerGuidance(observation: BrowserObservation, command: string): string | undefined {
    const policy = this.matchUrl(observation.url);
    if (!policy?.planner) return undefined;
    const dynamic = policy.planner.getGuidance?.(observation, command)?.trim();
    if (dynamic) return dynamic;
    const staticGuidance = policy.planner.guidance?.trim();
    return staticGuidance || undefined;
  }

  toDriverHintsResolver(): SiteDriverHintsResolver {
    return (url: string) => this.getDriverHints(url);
  }
}

export const BUILTIN_SITE_POLICIES: readonly SitePolicy[] = Object.freeze([IRCTC_SITE_POLICY]);

/**
 * Creates a fresh `SitePolicyRegistry` pre-loaded with Karta's built-in site policies
 * (starting with `IRCTC_SITE_POLICY` for `irctc.co.in` / `*.irctc.co.in`).
 */
export function createDefaultSitePolicyRegistry(): SitePolicyRegistry {
  return new SitePolicyRegistry(BUILTIN_SITE_POLICIES);
}

export const defaultSitePolicyRegistry = createDefaultSitePolicyRegistry();

export { IRCTC_SITE_POLICY } from "./site-policies/irctc.js";
