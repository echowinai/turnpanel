import { Bonjour, type ServiceConfig } from "bonjour-service";

/**
 * Discovery on the local network (cluster.md section 2): the mDNS/DNS-SD service `_turnpanel._tcp`
 * announcing a node's id, name and public key fingerprint. It only proposes: a discovered node is a
 * candidate to show in a list, and nothing is granted because it was seen.
 */

export interface DiscoveredNode {
  nodeId: string;
  name: string;
  /** SHA-256 of the node's public key, as the nodes table records it. */
  fingerprint: string;
  addresses: string[];
  port: number;
}

export interface Announcement {
  nodeId: string;
  name: string;
  fingerprint: string;
  port: number;
}

export interface Discovery {
  announce(a: Announcement): void;
  /** Calls `onFound` for every node seen, including this one if it hears itself. */
  browse(onFound: (n: DiscoveredNode) => void): void;
  stop(): Promise<void>;
}

export const SERVICE_TYPE = "turnpanel";

/**
 * The host name a node's address records are announced under. It must not be the computer's own name:
 * the OS already answers for that one, and a second responder claiming it makes macOS rename the computer
 * ("Mac-2.local is already in use"). A name from the node id is unique and stable.
 */
export function announcedHost(nodeId: string): string {
  return `turnpanel-${nodeId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}.local`;
}

/** What a node publishes: its service, with address records under its own host name. */
export function serviceConfig(a: Announcement): ServiceConfig {
  return {
    name: `turnpanel-${a.nodeId}`,
    host: announcedHost(a.nodeId),
    type: SERVICE_TYPE,
    protocol: "tcp",
    port: a.port,
    txt: { id: a.nodeId, name: a.name, fp: a.fingerprint },
  };
}

/** The mDNS implementation. Tests use a fake with the same shape. */
export function mdnsDiscovery(): Discovery {
  const bonjour = new Bonjour();
  let browser: ReturnType<Bonjour["find"]> | undefined;
  let published: ReturnType<Bonjour["publish"]> | undefined;
  return {
    announce(a) {
      published = bonjour.publish(serviceConfig(a));
    },
    browse(onFound) {
      browser = bonjour.find({ type: SERVICE_TYPE, protocol: "tcp" }, (service) => {
        const txt = (service.txt ?? {}) as Record<string, string>;
        if (!txt.id || !txt.fp) return;
        onFound({
          nodeId: txt.id,
          name: txt.name ?? txt.id,
          fingerprint: txt.fp,
          addresses: (service.addresses ?? []).filter((a) => !a.includes(":")),
          port: service.port,
        });
      });
    },
    stop() {
      browser?.stop();
      published?.stop?.();
      return new Promise<void>((resolve) => bonjour.destroy(() => resolve()));
    },
  };
}
