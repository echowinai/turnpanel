import type { NetworkPolicy } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { decide, hostMatches } from "./policy.js";

const base = { airGapped: false, internalAllow: [] as string[], port: 443 };
const allow = (hosts: string[], extraPorts: string[] = []): NetworkPolicy => ({
  mode: "allow_list",
  hosts,
  extraPorts,
});

describe("hostMatches", () => {
  it("matches wildcards on subdomains only", () => {
    expect(hostMatches("*.example.org", "api.example.org")).toBe(true);
    expect(hostMatches("*.example.org", "a.b.example.org")).toBe(true);
    expect(hostMatches("*.example.org", "example.org")).toBe(false);
    expect(hostMatches("*.example.org", "badexample.org")).toBe(false);
    expect(hostMatches("example.org", "EXAMPLE.org.")).toBe(true);
    expect(hostMatches("*", "anything.test")).toBe(true);
  });
});

describe("decide", () => {
  it("open allows web ports to any host and other ports only when listed", () => {
    const policy: NetworkPolicy = { mode: "open", extraPorts: ["22"] };
    expect(decide({ ...base, policy, host: "a.example.org" })).toEqual({ allowed: true });
    expect(decide({ ...base, policy, host: "a.example.org", port: 22 })).toEqual({ allowed: true });
    expect(decide({ ...base, policy, host: "a.example.org", port: 25 })).toEqual({
      allowed: false,
      reason: "port_not_allowed",
    });
  });

  it("allow list admits listed hosts with wildcards and refuses the rest", () => {
    const policy = allow(["github.com", "*.npmjs.org"]);
    expect(decide({ ...base, policy, host: "github.com" }).allowed).toBe(true);
    expect(decide({ ...base, policy, host: "registry.npmjs.org" }).allowed).toBe(true);
    expect(decide({ ...base, policy, host: "evil.example.org" })).toEqual({
      allowed: false,
      reason: "not_on_allow_list",
    });
  });

  it("extra ports can be limited to a host and can be ranges", () => {
    const policy = allow(["git.example.org", "other.example.org"], ["git.example.org:22", "8000-8100"]);
    expect(decide({ ...base, policy, host: "git.example.org", port: 22 }).allowed).toBe(true);
    expect(decide({ ...base, policy, host: "other.example.org", port: 22 }).allowed).toBe(false);
    expect(decide({ ...base, policy, host: "other.example.org", port: 8050 }).allowed).toBe(true);
  });

  it("offline allows only TurnPanel's internal names", () => {
    const policy: NetworkPolicy = { mode: "offline" };
    expect(decide({ ...base, policy, host: "turnpanel.internal", port: 80 }).allowed).toBe(true);
    expect(decide({ ...base, policy, host: "example.org" })).toEqual({
      allowed: false,
      reason: "policy_offline",
    });
  });

  it("air-gapped mode overrides an open policy and adds the admin's internal hosts", () => {
    const policy: NetworkPolicy = { mode: "open", extraPorts: [] };
    const input = {
      ...base,
      policy,
      airGapped: true,
      internalAllow: ["git.corp.example.org", "*.mirror.example.org"],
    };
    expect(decide({ ...input, host: "example.org" })).toEqual({ allowed: false, reason: "air_gapped" });
    expect(decide({ ...input, host: "git.corp.example.org", port: 22 }).allowed).toBe(true);
    expect(decide({ ...input, host: "apk.mirror.example.org" }).allowed).toBe(true);
    expect(decide({ ...input, host: "models.turnpanel.internal", port: 80 }).allowed).toBe(true);
  });
});
