import { hostname } from "node:os";
import { Service } from "bonjour-service";
import { describe, expect, it } from "vitest";
import { announcedHost, serviceConfig } from "./discovery.js";

const announcement = {
  nodeId: "node_01hzx3v8k2m4q6r8t0w2y4a6c8",
  name: "studio-mac",
  fingerprint: "fp",
  port: 7338,
};

describe("mDNS announcement", () => {
  it("never claims the computer's own host name, which would make macOS rename the computer", () => {
    // The same records bonjour-service sends; start and stop are only called by its registry.
    const records = new Service(
      serviceConfig(announcement),
      () => {},
      () => {},
    ).records();
    const own = hostname()
      .toLowerCase()
      .replace(/\.local$/, "");
    for (const r of records) {
      expect(r.name.toLowerCase().replace(/\.local$/, "")).not.toBe(own);
      if (r.type === "SRV")
        expect((r.data as { target: string }).target).toBe(announcedHost(announcement.nodeId));
    }
  });

  it("gives each node its own single-label .local name", () => {
    const host = announcedHost(announcement.nodeId);
    expect(host).toMatch(/^[a-z0-9-]{1,63}\.local$/);
    expect(announcedHost("node_01hzx3v8k2m4q6r8t0w2y4a6c9")).not.toBe(host);
  });
});
