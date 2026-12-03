import type { NetworkPolicy } from "@turnpanel/api";

/** Names that only mean something inside a VM (vm-networking.md §2). */
export const INTERNAL_NAMES = ["turnpanel.internal", "proxy.turnpanel.internal", "models.turnpanel.internal"];

const clean = (h: string) => h.toLowerCase().replace(/\.$/, "");

/** `*.example.org` matches any subdomain but not example.org itself; `*` matches everything. */
export function hostMatches(pattern: string, host: string): boolean {
  const p = clean(pattern);
  const h = clean(host);
  if (p === "*") return true;
  if (p.startsWith("*.")) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return p === h;
}

export const matchesAny = (patterns: readonly string[], host: string) =>
  patterns.some((p) => hostMatches(p, host));

/** Ports 80 and 443 follow the host rules; others need an entry like `22`, `8000-8100` or `git.example.org:22`. */
function extraPortAllows(extra: readonly string[], host: string, port: number): boolean {
  for (const entry of extra) {
    const m = /^(?:(.+):)?(\d+)(?:-(\d+))?$/.exec(entry.trim());
    if (!m) continue;
    if (m[1] && !hostMatches(m[1], host)) continue;
    const lo = Number(m[2]);
    const hi = m[3] ? Number(m[3]) : lo;
    if (port >= lo && port <= hi) return true;
  }
  return false;
}

export interface PolicyInput {
  policy: NetworkPolicy;
  /** Air-gapped mode forces offline plus the admin's internal allow list (config-and-air-gap.md §6). */
  airGapped: boolean;
  internalAllow: readonly string[];
  host: string;
  port: number;
}

export type Decision = { allowed: true } | { allowed: false; reason: string };

export function decide(input: PolicyInput): Decision {
  const { policy, airGapped, internalAllow, host, port } = input;
  const portOk = (extra: readonly string[]) =>
    port === 80 || port === 443 || extraPortAllows(extra, host, port);
  const internal = matchesAny(INTERNAL_NAMES, host);

  if (airGapped || policy.mode === "offline") {
    // An admin's internal host may use any port (a company Git server over SSH); the VM's own names only the web ports.
    if (airGapped && matchesAny(internalAllow, host)) return { allowed: true };
    if (internal && (port === 80 || port === 443)) return { allowed: true };
    return { allowed: false, reason: airGapped ? "air_gapped" : "policy_offline" };
  }
  if (policy.mode === "allow_list") {
    if (!internal && !matchesAny(policy.hosts, host)) return { allowed: false, reason: "not_on_allow_list" };
    return portOk(policy.extraPorts) ? { allowed: true } : { allowed: false, reason: "port_not_allowed" };
  }
  return portOk(policy.extraPorts) ? { allowed: true } : { allowed: false, reason: "port_not_allowed" };
}
